import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
// fake-indexeddb clones stored values with Node's structuredClone(), which only
// round-trips Node's OWN Blob class -- happy-dom's global `Blob` (the one `new
// Blob(...)` resolves to in this test environment) is a different class that
// structuredClone falls back to cloning as a plain object, silently losing its
// Blob-ness. Using node:buffer's Blob explicitly for anything that gets stored
// and read back here sidesteps that -- a test-environment quirk, not a real
// IndexedDB limitation (real browsers round-trip Blobs from either global fine).
import { Blob } from 'node:buffer';
import { DB_NAME, DB_VERSION, SPELLS_STORE_NAME } from '../../config/api';

// A fresh IDBFactory per test gives each one a genuinely empty, isolated
// IndexedDB -- no leftover databases/records from a previous test, and no need to
// track and delete specific database names by hand.
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  // Deleting a spell's versions takes a key range (its sealed files, by key prefix).
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.resetModules();
});

// db/index.ts keeps module-level state (the cached openDB() promise, and a
// "migration already attempted this session" flag) that must NOT leak between
// tests -- vi.resetModules() above discards the previous module instance, so
// each test imports a genuinely fresh one.
const importDb = () => import('../index');

const seedSpell = (overrides: Partial<{ title: string; userId: string; pagesContent: string }> = {}) => ({
  title: overrides.title ?? 'Test Spell',
  userId: overrides.userId ?? 'user-1',
  pagesContent: overrides.pagesContent ?? '[]',
});

describe('db/index.ts CRUD', () => {
  it('saveSpellToDB creates a record with a generated id, createdAt, and default progress', async () => {
    const { saveSpellToDB, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell());

    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);

    const spell = await getSpellById(id, 'user-1');
    expect(spell).toMatchObject({ id, title: 'Test Spell', userId: 'user-1' });
    expect(spell?.createdAt).toBeInstanceOf(Date);
    expect(spell?.progress).toEqual({ currentPage: 0, pagesProgress: [], lastReadSentenceIndex: 0 });
  });

  it('saveSpellToDB persists social/feed metadata (description/author/tags/language) when provided, all optional (TCORE-97)', async () => {
    const { saveSpellToDB, getSpellById } = await importDb();
    const id = await saveSpellToDB({
      ...seedSpell(),
      description: 'A tale of dragons',
      author: 'Jane Doe',
      tags: ['fantasy', 'adventure'],
      language: 'en',
    });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.description).toBe('A tale of dragons');
    expect(spell?.author).toBe('Jane Doe');
    expect(spell?.tags).toEqual(['fantasy', 'adventure']);
    expect(spell?.language).toBe('en');
  });

  it('saveSpellToDB works with none of the new metadata fields set (all optional)', async () => {
    const { saveSpellToDB, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell());

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.description).toBeUndefined();
    expect(spell?.author).toBeUndefined();
    expect(spell?.tags).toBeUndefined();
    expect(spell?.language).toBeUndefined();
  });

  it('getSpellsFromDB returns only the requesting user\'s spells via the userId index', async () => {
    const { saveSpellToDB, getSpellsFromDB } = await importDb();
    await saveSpellToDB(seedSpell({ title: 'Mine', userId: 'user-1' }));
    await saveSpellToDB(seedSpell({ title: 'Not mine', userId: 'user-2' }));

    const mine = await getSpellsFromDB('user-1');
    expect(mine).toHaveLength(1);
    expect(mine[0].title).toBe('Mine');
  });

  // Asked before the session is read, a list must not show the other accounts' spells this
  // browser holds: they'd show, then vanish once the caster is known.
  it('getSpellsFromDB lists nothing without a caster', async () => {
    const { saveSpellToDB, getSpellsFromDB } = await importDb();
    await saveSpellToDB(seedSpell({ title: 'Another account\'s', userId: 'user-2' }));

    expect(await getSpellsFromDB(undefined)).toEqual([]);
    expect(await getSpellsFromDB('')).toEqual([]);
  });

  // A list never holds every spell's pages (images and all) in memory: only whether a spell
  // has them, how many, and their size.
  it('getSpellsFromDB lists spells without their pages, with their count, and their size when asked', async () => {
    const { saveSpellToDB, getSpellsFromDB, getSpellById } = await importDb();
    const pages = JSON.stringify([{ type: 'doc', content: [] }, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'say "type":"doc", ñandú 漢字 🧙‍♂️' }] }] }]);
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', pagesContent: pages }));

    const [listed] = await getSpellsFromDB('user-1');
    expect(listed.pagesContent).toBeUndefined();
    expect(listed.originalPagesContent).toBeUndefined();
    // Measuring the pages is the costly part: a plain list doesn't.
    expect(listed.listedPages).toEqual({ present: true, count: 2 });
    const [sized] = await getSpellsFromDB('user-1', { sizes: true });
    expect(sized.listedPages).toEqual({ present: true, count: 2, bytes: new TextEncoder().encode(pages).length });
    // Read on its own, a spell has its pages.
    expect((await getSpellById(id, 'user-1'))?.pagesContent).toBe(pages);
  });

  it('utf8Length counts what UTF-8 takes, as encoding it would, without encoding it', async () => {
    const { utf8Length } = await importDb();
    for (const text of ['', 'plain', 'ñandú', '漢字', '🧙‍♂️ spell', 'a\ud800b', 'end\ud800', '\udc00 alone', 'pair \ud83d\ude00']) {
      expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
    }
  });

  it('getSpellsFromDB returns an empty list for a user with no spells', async () => {
    const { getSpellsFromDB } = await importDb();
    expect(await getSpellsFromDB('nobody')).toEqual([]);
  });

  it('getSpellsFromDB falls back to a type-tolerant full scan when the index lookup misses', async () => {
    // Simulates historical data where userId was stored as a number but the
    // current session id is a string -- the userId INDEX lookup (exact match)
    // finds nothing, but the fallback scan's sameUser() string comparison does.
    const { saveSpellToDB, getSpellsFromDB } = await importDb();
    // @ts-expect-error -- deliberately mistyped userId to model legacy data
    await saveSpellToDB(seedSpell({ title: 'Legacy', userId: 42 }));

    const result = await getSpellsFromDB('42');
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('Legacy');
  });

  it('getSpellById returns undefined when the spell exists but belongs to a different user', async () => {
    const { saveSpellToDB, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    expect(await getSpellById(id, 'user-2')).toBeUndefined();
  });

  it('getSpellById returns undefined for a non-existent id', async () => {
    const { getSpellById } = await importDb();
    expect(await getSpellById('does-not-exist', 'user-1')).toBeUndefined();
  });

  it('deleteSpellFromDB deletes only when the requesting user matches', async () => {
    const { saveSpellToDB, deleteSpellFromDB, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await deleteSpellFromDB(id, 'user-1');
    expect(await getSpellById(id, 'user-1')).toBeUndefined();
  });

  it('deleteSpellFromDB rejects and leaves the record intact for a mismatched user', async () => {
    const { saveSpellToDB, deleteSpellFromDB } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await expect(deleteSpellFromDB(id, 'user-2')).rejects.toBeTruthy();

    // Re-import is unnecessary (same module instance, same cached DB connection) --
    // read back through a fresh call to confirm the record really does survive.
    const { getSpellById } = await importDb();
    expect(await getSpellById(id, 'user-1')).toBeDefined();
  });

  it('deleteSpellFromDB rejects for a non-existent id', async () => {
    const { deleteSpellFromDB } = await importDb();
    await expect(deleteSpellFromDB('missing', 'user-1')).rejects.toBeTruthy();
  });

  it('updateSpellContent updates title/pagesContent only for the matching user', async () => {
    const { saveSpellToDB, updateSpellContent, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Old' }));

    await updateSpellContent(id, 'user-1', { title: 'New', pagesContent: '[1]' });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.title).toBe('New');
    expect(spell?.pagesContent).toBe('[1]');
  });

  it('updateSpellContent rejects for a mismatched user without changing the record', async () => {
    const { saveSpellToDB, updateSpellContent, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Old' }));

    await expect(updateSpellContent(id, 'user-2', { title: 'New', pagesContent: '[1]' })).rejects.toThrow();
    expect((await getSpellById(id, 'user-1'))?.title).toBe('Old');
  });

  it('updateSpellContent also persists description/author/tags/language when provided (TCORE-103)', async () => {
    const { saveSpellToDB, updateSpellContent, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await updateSpellContent(id, 'user-1', {
      title: 'New',
      pagesContent: '[1]',
      description: 'A tale of dragons',
      author: 'Jane Doe',
      tags: ['fantasy', 'adventure'],
      language: 'en',
    });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.description).toBe('A tale of dragons');
    expect(spell?.author).toBe('Jane Doe');
    expect(spell?.tags).toEqual(['fantasy', 'adventure']);
    expect(spell?.language).toBe('en');
  });

  it('updateSpellContent still works with none of the metadata fields set', async () => {
    const { saveSpellToDB, updateSpellContent, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await updateSpellContent(id, 'user-1', { title: 'New', pagesContent: '[1]' });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.title).toBe('New');
    expect(spell?.description).toBeUndefined();
  });

  it('updateSpellFull replaces content fields while preserving the rest of the record', async () => {
    const { saveSpellToDB, updateSpellFull, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Old' }));
    const coverBlob = new Blob(['cover-bytes'], { type: 'image/png' });

    await updateSpellFull(id, 'user-1', { title: 'New', pagesContent: '[2]', cover: coverBlob as unknown as globalThis.Blob });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.title).toBe('New');
    expect(spell?.pagesContent).toBe('[2]');
    expect(spell?.cover).toBeInstanceOf(Blob);
    // Fields not part of the update (e.g. progress from saveSpellToDB) survive the spread.
    expect(spell?.progress).toEqual({ currentPage: 0, pagesProgress: [], lastReadSentenceIndex: 0 });
  });

  it('getSpellOriginalPages returns the field only for the matching user', async () => {
    const { saveSpellToDB, updateSpellFull, getSpellOriginalPages } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await updateSpellFull(id, 'user-1', { title: 'T', pagesContent: '[]', originalPagesContent: 'ORIGINAL' });

    expect(await getSpellOriginalPages(id, 'user-1')).toBe('ORIGINAL');
    expect(await getSpellOriginalPages(id, 'user-2')).toBeUndefined();
  });

  it('updateSpellProgress updates progress only for the matching user', async () => {
    const { saveSpellToDB, updateSpellProgress, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    const progress = { currentPage: 5, pagesProgress: [1, 2, 3], lastReadSentenceIndex: 12 };

    await updateSpellProgress(id, 'user-1', progress);

    expect((await getSpellById(id, 'user-1'))?.progress).toEqual(progress);
  });

  it('updateSpellProgress rejects for a mismatched user', async () => {
    const { saveSpellToDB, updateSpellProgress } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await expect(
      updateSpellProgress(id, 'user-2', { currentPage: 1, pagesProgress: [], lastReadSentenceIndex: 0 })
    ).rejects.toThrow();
  });

  describe('reading progress in its own database (backward compatible)', () => {
    // The spell record exactly as stored, bypassing getSpellById's progress overlay.
    const rawSpell = async (id: string) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = db.transaction(SPELLS_STORE_NAME, 'readonly').objectStore(SPELLS_STORE_NAME).get(id);
        req.onsuccess = () => { resolve(req.result); db.close(); };
        req.onerror = () => reject(req.error);
      });
    };
    const progressAt = (lastReadSentenceIndex: number) => ({ currentPage: 3, pagesProgress: [], lastReadSentenceIndex });

    it('a spell with no stored progress yet (every existing spell) keeps reading its embedded progress', async () => {
      const { saveSpellToDB, getSpellById, getSpellsFromDB } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      const embedded = (await rawSpell(id)).progress;
      expect((await getSpellById(id, 'user-1'))?.progress).toEqual(embedded);
      expect((await getSpellsFromDB('user-1'))[0].progress).toEqual(embedded);
    });

    it('a progress update is read back everywhere, without rewriting the spell record', async () => {
      const { saveSpellToDB, updateSpellProgress, getSpellById, getSpellsFromDB } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      const before = await rawSpell(id);
      await updateSpellProgress(id, 'user-1', progressAt(7));
      expect((await getSpellById(id, 'user-1'))?.progress).toEqual(progressAt(7));
      expect((await getSpellsFromDB('user-1'))[0].progress).toEqual(progressAt(7));
      // The record itself -- embedded progress included -- is left exactly as it was.
      expect(await rawSpell(id)).toEqual(before);
    });

    it("ignores a stored progress record that belongs to another user", async () => {
      const { saveSpellToDB, getSpellById } = await importDb();
      const { setStoredProgress } = await import('../spellProgress');
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await setStoredProgress(id, 'user-2', progressAt(99));
      expect((await getSpellById(id, 'user-1'))?.progress?.lastReadSentenceIndex).toBe(0);
    });

    it('accepts progress for a legacy spell stored under a differently-typed userId', async () => {
      const { saveSpellToDB, updateSpellProgress, getSpellById } = await importDb();
      // @ts-expect-error -- deliberately mistyped userId to model legacy data
      const id = await saveSpellToDB(seedSpell({ userId: 42 }));
      await updateSpellProgress(id, '42', progressAt(5));
      expect((await getSpellById(id, '42'))?.progress).toEqual(progressAt(5));
    });

    it('deleting a spell also removes its stored progress', async () => {
      const { saveSpellToDB, updateSpellProgress, deleteSpellFromDB } = await importDb();
      const { getStoredProgress } = await import('../spellProgress');
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await updateSpellProgress(id, 'user-1', progressAt(2));
      await deleteSpellFromDB(id, 'user-1');
      expect(await getStoredProgress(id)).toBeUndefined();
    });

    it('clearAllData also clears stored progress', async () => {
      const { saveSpellToDB, updateSpellProgress, clearAllData } = await importDb();
      const { getAllStoredProgress } = await import('../spellProgress');
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await updateSpellProgress(id, 'user-1', progressAt(2));
      await clearAllData();
      expect((await getAllStoredProgress()).size).toBe(0);
    });

    // A spell saved before the progress database existed: its position lives only on the
    // record itself (what every spell read before that change looks like on disk).
    const embedProgress = async (id: string, progress: unknown) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const record = await rawSpell(id);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(SPELLS_STORE_NAME, 'readwrite');
        tx.objectStore(SPELLS_STORE_NAME).put({ ...record, progress });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      });
    };

    describe('resetting', () => {
      it('sends a spell back to the start, even one whose position is only embedded on its record', async () => {
        const { saveSpellToDB, resetSpellProgress, getSpellById, initialSpellProgress } = await importDb();
        const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
        await embedProgress(id, progressAt(9));
        expect((await getSpellById(id, 'user-1'))?.progress).toEqual(progressAt(9));
        await resetSpellProgress(id, 'user-1');
        expect((await getSpellById(id, 'user-1'))?.progress).toEqual(initialSpellProgress());
      });

      it("never touches the spell record's own embedded progress", async () => {
        const { saveSpellToDB, resetSpellProgress } = await importDb();
        const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
        await embedProgress(id, progressAt(9));
        await resetSpellProgress(id, 'user-1');
        expect((await rawSpell(id)).progress).toEqual(progressAt(9));
      });

      it("refuses to reset another user's spell", async () => {
        const { saveSpellToDB, resetSpellProgress } = await importDb();
        const id = await saveSpellToDB(seedSpell({ userId: 'user-2' }));
        await expect(resetSpellProgress(id, 'user-1')).rejects.toThrow();
      });

      it("resets every spell of the user at once, and only theirs", async () => {
        const { saveSpellToDB, updateSpellProgress, resetAllSpellProgress, getSpellsFromDB, initialSpellProgress } = await importDb();
        const a = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'A' }));
        const b = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'B' }));
        const other = await saveSpellToDB(seedSpell({ userId: 'user-2', title: 'Other' }));
        await updateSpellProgress(a, 'user-1', progressAt(4));
        await embedProgress(b, progressAt(6));
        await updateSpellProgress(other, 'user-2', progressAt(8));

        expect(await resetAllSpellProgress('user-1')).toBe(2);
        (await getSpellsFromDB('user-1')).forEach(spell => expect(spell.progress).toEqual(initialSpellProgress()));
        expect((await getSpellsFromDB('user-2'))[0].progress).toEqual(progressAt(8));
      });

      it('resets legacy spells stored under a differently-typed userId', async () => {
        const { saveSpellToDB, updateSpellProgress, resetAllSpellProgress, getSpellsFromDB, initialSpellProgress } = await importDb();
        // @ts-expect-error -- deliberately mistyped userId to model legacy data
        const id = await saveSpellToDB(seedSpell({ userId: 42 }));
        await updateSpellProgress(id, '42', progressAt(5));
        expect(await resetAllSpellProgress('42')).toBe(1);
        expect((await getSpellsFromDB('42'))[0].progress).toEqual(initialSpellProgress());
      });
    });

    it('a progress write for a spell deleted meanwhile is refused, leaving no record behind', async () => {
      const { saveSpellToDB, updateSpellProgress, deleteSpellFromDB } = await importDb();
      const { getAllStoredProgress } = await import('../spellProgress');
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await updateSpellProgress(id, 'user-1', progressAt(1)); // ownership now remembered
      await deleteSpellFromDB(id, 'user-1');
      await expect(updateSpellProgress(id, 'user-1', progressAt(2))).rejects.toThrow();
      expect((await getAllStoredProgress()).has(id)).toBe(false);
    });
  });

  describe('cover frames in their own database (backward compatible)', () => {
    const openSpells = () => new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    // The spell record exactly as stored, bypassing the overlays getSpellById applies.
    const rawSpell = async (id: string) => {
      const db = await openSpells();
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = db.transaction(SPELLS_STORE_NAME, 'readonly').objectStore(SPELLS_STORE_NAME).get(id);
        req.onsuccess = () => { resolve(req.result); db.close(); };
        req.onerror = () => reject(req.error);
      });
    };
    // A spell whose frame was picked before this database existed: embedded on the record.
    const embedFrame = async (id: string, coverFrameId: string | null) => {
      const record = await rawSpell(id);
      const db = await openSpells();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(SPELLS_STORE_NAME, 'readwrite');
        tx.objectStore(SPELLS_STORE_NAME).put({ ...record, coverFrameId });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      });
    };

    it('a frame pick is read back everywhere, without rewriting the spell record', async () => {
      const { saveSpellToDB, updateSpellCoverFrame, getSpellById, getSpellsFromDB } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      const before = await rawSpell(id);
      await updateSpellCoverFrame(id, 'user-1', 'grimoire');
      expect((await getSpellById(id, 'user-1'))?.coverFrameId).toBe('grimoire');
      expect((await getSpellsFromDB('user-1'))[0].coverFrameId).toBe('grimoire');
      expect(await rawSpell(id)).toEqual(before);
    });

    it('a frame picked before (embedded on the record) keeps showing until it changes', async () => {
      const { saveSpellToDB, updateSpellCoverFrame, getSpellById } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await embedFrame(id, 'grimoire');
      expect((await getSpellById(id, 'user-1'))?.coverFrameId).toBe('grimoire');
      await updateSpellCoverFrame(id, 'user-1', null);
      expect((await getSpellById(id, 'user-1'))?.coverFrameId).toBeNull();
    });

    it('going back to the default (undefined) overrides an embedded pick too', async () => {
      const { saveSpellToDB, updateSpellCoverFrame, getSpellById } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await embedFrame(id, 'grimoire');
      await updateSpellCoverFrame(id, 'user-1', undefined);
      expect((await getSpellById(id, 'user-1'))?.coverFrameId).toBeUndefined();
    });

    it("refuses a pick for someone else's spell", async () => {
      const { saveSpellToDB, updateSpellCoverFrame } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await expect(updateSpellCoverFrame(id, 'user-2', 'grimoire')).rejects.toThrow();
    });

    it('deleting a spell, or clearing all data, removes its stored frame', async () => {
      const { saveSpellToDB, updateSpellCoverFrame, deleteSpellFromDB, clearAllData } = await importDb();
      const { getStoredCoverFrame, getAllStoredCoverFrames } = await import('../spellCoverFrames');
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await updateSpellCoverFrame(id, 'user-1', 'grimoire');
      await deleteSpellFromDB(id, 'user-1');
      expect(await getStoredCoverFrame(id)).toBeUndefined();

      const other = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await updateSpellCoverFrame(other, 'user-1', 'grimoire');
      await clearAllData();
      expect((await getAllStoredCoverFrames()).size).toBe(0);
    });
  });

  describe('covers kept in memory', () => {
    it('is unknown until the spell has been read, then known (cover or none) without another read', async () => {
      const { saveSpellToDB, getSpellsFromDB, getCachedSpellCover } = await importDb();
      const cover = new Blob(['img'], { type: 'image/jpeg' }) as unknown as globalThis.Blob;
      const withCover = await saveSpellToDB({ ...seedSpell({ userId: 'user-1' }), cover });
      const without = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'No cover' }));
      expect(getCachedSpellCover(withCover)).toBeUndefined();
      await getSpellsFromDB('user-1');
      expect(getCachedSpellCover(withCover)).toBeTruthy();
      expect(getCachedSpellCover(without)).toBeNull();
    });

    it('getSpellCover reads the spell once when unknown, then answers from memory', async () => {
      const { saveSpellToDB, getSpellCover, getCachedSpellCover } = await importDb();
      const cover = new Blob(['img'], { type: 'image/jpeg' }) as unknown as globalThis.Blob;
      const id = await saveSpellToDB({ ...seedSpell({ userId: 'user-1' }), cover });
      expect(await getSpellCover(id, 'user-1')).toBeTruthy();
      expect(getCachedSpellCover(id)).toBeTruthy();
    });

    it('follows a cover change and forgets a deleted spell', async () => {
      const { saveSpellToDB, getSpellById, updateSpellFull, deleteSpellFromDB, getCachedSpellCover } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await getSpellById(id, 'user-1');
      expect(getCachedSpellCover(id)).toBeNull();
      const cover = new Blob(['new'], { type: 'image/jpeg' }) as unknown as globalThis.Blob;
      await updateSpellFull(id, 'user-1', { title: 'T', pagesContent: '[]', cover });
      expect(getCachedSpellCover(id)).toBeTruthy();
      await deleteSpellFromDB(id, 'user-1');
      expect(getCachedSpellCover(id)).toBeUndefined();
    });

    it("forgets a cover another tab changed, so it's read again instead of shown stale", async () => {
      const { saveSpellToDB, getSpellById, getCachedSpellCover } = await importDb();
      const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
      await getSpellById(id, 'user-1');
      expect(getCachedSpellCover(id)).toBeNull();
      // Another tab's db module announcing a cover change for this spell.
      const otherTab = new BroadcastChannel('spellcast-covers');
      otherTab.postMessage({ id });
      await vi.waitFor(() => expect(getCachedSpellCover(id)).toBeUndefined());
      otherTab.close();
    });
  });

  it('concurrent getSpellById calls for the same spell share one read but each get their own copy', async () => {
    const { saveSpellToDB, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Shared' }));
    const [a, b] = await Promise.all([getSpellById(id, 'user-1'), getSpellById(id, 'user-1')]);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    a!.title = 'Mutated';
    expect(b!.title).toBe('Shared');
    expect((await getSpellById(id, 'user-1'))?.title).toBe('Shared');
  });

  it('updateSpellMetadata updates only description/author/tags/language, never touching title/pagesContent (TCORE-103)', async () => {
    const { saveSpellToDB, updateSpellMetadata, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Original Title', pagesContent: '[1,2,3]' }));

    await updateSpellMetadata(id, 'user-1', {
      description: 'A tale of dragons',
      author: 'Jane Doe',
      tags: ['fantasy', 'adventure'],
      language: 'en',
    });

    const spell = await getSpellById(id, 'user-1');
    expect(spell?.description).toBe('A tale of dragons');
    expect(spell?.author).toBe('Jane Doe');
    expect(spell?.tags).toEqual(['fantasy', 'adventure']);
    expect(spell?.language).toBe('en');
    // Untouched -- this is the whole point of a metadata-only update.
    expect(spell?.title).toBe('Original Title');
    expect(spell?.pagesContent).toBe('[1,2,3]');
  });

  it('updateSpellMetadata also updates the title when the PDF metadata includes one', async () => {
    const { saveSpellToDB, updateSpellMetadata, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Original Title' }));

    await updateSpellMetadata(id, 'user-1', { title: 'Title From PDF' });

    expect((await getSpellById(id, 'user-1'))?.title).toBe('Title From PDF');
  });

  it('updateSpellMetadata leaves the existing title untouched when the PDF metadata has none (title is required, unlike the other fields)', async () => {
    const { saveSpellToDB, updateSpellMetadata, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', title: 'Original Title' }));

    await updateSpellMetadata(id, 'user-1', { title: undefined, author: 'Jane Doe' });

    expect((await getSpellById(id, 'user-1'))?.title).toBe('Original Title');
  });

  it('updateSpellMetadata clears a field that used to have a value when re-extraction finds none (sync, not merge)', async () => {
    const { saveSpellToDB, updateSpellMetadata, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await updateSpellMetadata(id, 'user-1', { author: 'Old Author' });

    await updateSpellMetadata(id, 'user-1', { author: undefined });

    expect((await getSpellById(id, 'user-1'))?.author).toBeUndefined();
  });

  it('updateSpellMetadata rejects for a mismatched user without changing the record', async () => {
    const { saveSpellToDB, updateSpellMetadata, getSpellById } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await expect(updateSpellMetadata(id, 'user-2', { author: 'Someone' })).rejects.toThrow();
    expect((await getSpellById(id, 'user-1'))?.author).toBeUndefined();
  });

  it('updateSpellMetadata rejects for a non-existent id', async () => {
    const { updateSpellMetadata } = await importDb();
    await expect(updateSpellMetadata('missing', 'user-1', { author: 'Someone' })).rejects.toThrow();
  });

  it('clearAllData empties the spells store', async () => {
    const { saveSpellToDB, clearAllData, getSpellsFromDB } = await importDb();
    await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    await clearAllData();

    expect(await getSpellsFromDB('user-1')).toEqual([]);
  });

  it('deleteSpellFromDB also deletes the spell\'s original PDF from the separate store (TCORE-90)', async () => {
    const { saveSpellToDB, deleteSpellFromDB } = await importDb();
    const { setOriginalPdf, getOriginalPdf } = await import('../originalPdfs');
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await setOriginalPdf(id, new Blob(['%PDF-1.4']) as unknown as globalThis.Blob);

    await deleteSpellFromDB(id, 'user-1');

    expect(await getOriginalPdf(id)).toBeNull();
  });

  // Its seals, versions and sealed files: nothing else would ever reach them again.
  it('deleteSpellFromDB also deletes the spell\'s versions', async () => {
    const { saveSpellToDB, deleteSpellFromDB, getSpellById } = await importDb();
    const { spellRepository } = await import('../../utils/spellVersions');
    const { getRepo, getVersions } = await import('../spellRepository');
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1', pagesContent: JSON.stringify([{ type: 'doc', content: [] }]) }));
    await spellRepository((await getSpellById(id, 'user-1'))!);
    expect(await getRepo(id)).toBeDefined();

    await deleteSpellFromDB(id, 'user-1');

    expect(await getRepo(id)).toBeUndefined();
    expect(await getVersions(id)).toEqual([]);
  });

  it('deleteSpellFromDB also clears the spell\'s cached audio, instead of leaving it orphaned forever (TCORE-118)', async () => {
    const { saveSpellToDB, deleteSpellFromDB } = await importDb();
    const { setCachedAudio, getCachedAudio } = await import('../audioCache');
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    await setCachedAudio(id, 1, 'some-voice', new Blob(['audio']) as unknown as globalThis.Blob, []);

    await deleteSpellFromDB(id, 'user-1');

    expect(await getCachedAudio(id, 1, 'some-voice')).toBeNull();
  });
});

describe('db/index.ts schema setup and legacy migration', () => {
  it('creates the spells store (with its indexes) on a brand-new database', async () => {
    const { saveSpellToDB, getSpellsFromDB } = await importDb();
    // No pre-existing database at all -- openDB() must run onupgradeneeded itself
    // and create a working, indexed `spells` store from scratch.
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    const spells = await getSpellsFromDB('user-1'); // exercises the userId index
    expect(spells.map((s) => s.id)).toContain(id);
  });

  it('migrates pre-existing legacy "documents" records into "spells" in the background', async () => {
    // Seed a pre-existing database at a version BEFORE `spells` ever existed, with
    // a legacy `documents` store already populated -- mirrors a real upgrading
    // user's browser (TCORE-78).
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const store = db.createObjectStore('documents', { keyPath: 'id' });
        store.createIndex('userId', 'userId', { unique: false });
      };
      req.onsuccess = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const tx = db.transaction('documents', 'readwrite');
        tx.objectStore('documents').add({ id: 'legacy-1', title: 'Legacy Doc', userId: 'user-1', createdAt: new Date() });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const { getSpellsFromDB, onSpellsMigrated } = await importDb();
    const migratedPromise = new Promise<boolean>((resolve) => {
      onSpellsMigrated(() => resolve(true));
      setTimeout(() => resolve(false), 2000);
    });
    // Calling any CRUD function is what actually triggers openDB() -- and
    // therefore the background migration -- for the first time. The migration
    // itself is fire-and-forget from inside openDB(), so this first call can
    // resolve before the copy finishes; the REAL assertion below re-queries only
    // after migratedPromise confirms the copy actually completed.
    await getSpellsFromDB('user-1');
    const migrated = await migratedPromise;
    const spells = await getSpellsFromDB('user-1');
    expect(spells.some((s) => s.id === 'legacy-1' && s.title === 'Legacy Doc')).toBe(true);
    expect(migrated).toBe(true);
  });

  it('does not touch (or fail on) a database that never had a legacy "documents" store', async () => {
    const { getSpellsFromDB } = await importDb();
    await expect(getSpellsFromDB('user-1')).resolves.toEqual([]);
  });

  it('recovers a database that is missing the spells store despite already being at DB_VERSION', async () => {
    // Simulates the historical production bug this module documents fixing: a
    // database that reached DB_VERSION through some unrelated path, without ever
    // getting the `spells` store created (so onupgradeneeded never fires again for
    // this version). openDB() must add the store via a forced version bump --
    // never delete anything.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => { /* deliberately create nothing */ };
      req.onsuccess = (e) => { (e.target as IDBOpenDBRequest).result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });

    const { saveSpellToDB, getSpellsFromDB } = await importDb();
    const id = await saveSpellToDB(seedSpell({ userId: 'user-1' }));
    expect((await getSpellsFromDB('user-1')).map((s) => s.id)).toContain(id);
  });

  it('migrates a legacy spell\'s embedded pdf/originalPdf blob into the separate original-pdf store, then strips those fields (TCORE-90)', async () => {
    // Seed a `spells` record the way it looked BEFORE this migration -- with the PDF
    // blobs embedded directly on the record, as any real pre-existing browser has today.
    // Written directly against the raw store (bypassing saveSpellToDB, which no longer
    // accepts pdf/originalPdf) to faithfully model what's already on disk for real users.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const store = db.createObjectStore(SPELLS_STORE_NAME, { keyPath: 'id' });
        store.createIndex('userId', 'userId', { unique: false });
      };
      req.onsuccess = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const tx = db.transaction(SPELLS_STORE_NAME, 'readwrite');
        tx.objectStore(SPELLS_STORE_NAME).add({
          id: 'legacy-pdf-1',
          title: 'Legacy Spell',
          userId: 'user-1',
          createdAt: new Date(),
          pdf: new Blob(['%PDF-1.4 working']),
          originalPdf: new Blob(['%PDF-1.4 original']),
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const { getSpellById, onOriginalPdfsMigrated } = await importDb();
    const { getOriginalPdf } = await import('../originalPdfs');
    const migratedPromise = new Promise<boolean>((resolve) => {
      onOriginalPdfsMigrated(() => resolve(true));
      setTimeout(() => resolve(false), 2000);
    });

    // Triggers openDB(), which fires the migration in the background.
    await getSpellById('legacy-pdf-1', 'user-1');
    const migrated = await migratedPromise;
    expect(migrated).toBe(true);

    // The blob now lives in the dedicated store -- never lost.
    const movedBlob = await getOriginalPdf('legacy-pdf-1');
    expect(movedBlob).not.toBeNull();
    await expect(movedBlob!.text()).resolves.toBe('%PDF-1.4 original');

    // ...and the legacy fields are gone from the spell record itself, everything else intact.
    const spell = await getSpellById('legacy-pdf-1', 'user-1');
    expect(spell).not.toHaveProperty('pdf');
    expect(spell).not.toHaveProperty('originalPdf');
    expect(spell?.title).toBe('Legacy Spell');
  });

  it('does not lose a concurrent write that lands while the migration is still running (no lost-update, TCORE-90 review)', async () => {
    // Same legacy seed as above.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const store = db.createObjectStore(SPELLS_STORE_NAME, { keyPath: 'id' });
        store.createIndex('userId', 'userId', { unique: false });
      };
      req.onsuccess = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        const tx = db.transaction(SPELLS_STORE_NAME, 'readwrite');
        tx.objectStore(SPELLS_STORE_NAME).add({
          id: 'legacy-pdf-2',
          title: 'Legacy Spell 2',
          userId: 'user-1',
          createdAt: new Date(),
          pdf: new Blob(['%PDF-1.4 working']),
          originalPdf: new Blob(['%PDF-1.4 original']),
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const { getSpellById, updateSpellProgress, onOriginalPdfsMigrated } = await importDb();
    const originalPdfsModule = await import('../originalPdfs');

    // The migration awaits setOriginalPdf() (copying the blob out) BEFORE it strips the
    // fields from the spell record -- that gap is exactly when a real user action (reading
    // a page while the background migration is still running) can write to the SAME
    // record. Hooking the real setOriginalPdf to also perform that write reproduces the
    // race deterministically instead of depending on incidental timing.
    const realSetOriginalPdf = originalPdfsModule.setOriginalPdf;
    vi.spyOn(originalPdfsModule, 'setOriginalPdf').mockImplementation(async (spellId, blob) => {
      await realSetOriginalPdf(spellId, blob);
      if (spellId === 'legacy-pdf-2') {
        await updateSpellProgress('legacy-pdf-2', 'user-1', { currentPage: 9, pagesProgress: [1, 2, 3], lastReadSentenceIndex: 42 });
      }
    });

    const migratedPromise = new Promise<boolean>((resolve) => {
      onOriginalPdfsMigrated(() => resolve(true));
      setTimeout(() => resolve(false), 2000);
    });
    await getSpellById('legacy-pdf-2', 'user-1');
    expect(await migratedPromise).toBe(true);

    const spell = await getSpellById('legacy-pdf-2', 'user-1');
    // The migration's own write must never clobber the concurrent progress update with a
    // stale pre-migration snapshot.
    expect(spell?.progress).toEqual({ currentPage: 9, pagesProgress: [1, 2, 3], lastReadSentenceIndex: 42 });
    expect(spell).not.toHaveProperty('pdf');
    expect(spell).not.toHaveProperty('originalPdf');
  });
});

describe('connection lifecycle', () => {
  it('closes gracefully instead of blocking another connection that requests a version bump (e.g. a newer tab after a deploy)', async () => {
    const { saveSpellToDB } = await importDb();
    await saveSpellToDB(seedSpell({ userId: 'user-1' }));

    // Without an onversionchange handler, this module's cached connection would never
    // close itself, and the request below would block forever (onblocked fires, and
    // onupgradeneeded/onsuccess never do) instead of completing.
    let blocked = false;
    await new Promise<void>((resolve, reject) => {
      const bump = globalThis.indexedDB.open(DB_NAME, DB_VERSION + 1);
      bump.onupgradeneeded = () => {};
      bump.onblocked = () => { blocked = true; };
      bump.onsuccess = () => { bump.result.close(); resolve(); };
      bump.onerror = () => reject(bump.error);
    });

    expect(blocked).toBe(false);
  });
});

// Sanity check that this suite is actually exercising the real, configured store
// name rather than an assumption baked into the test file.
describe('config sanity', () => {
  it('SPELLS_STORE_NAME matches what the suite above assumes', () => {
    expect(SPELLS_STORE_NAME).toBe('spells');
  });
});

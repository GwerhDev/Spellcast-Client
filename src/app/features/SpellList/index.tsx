import s from './index.module.css';
import grid from '../../components/SpellGrid/index.module.css';
import React, { useEffect, useRef, useState } from 'react';
import { getSpellsFromDB } from '../../../db';
import { getAllOriginalPdfIds } from '../../../db/originalPdfs';
import { useAppSelector } from '../../../store/hooks';
import { Spell } from '../../../interfaces';
import { SpellCard } from '../../components/Cards/SpellCard';
import { SpellDetailModal, type SpellDetailOrigin } from '../../components/Modals/SpellDetailModal';
import { EmptyState } from '../../components/EmptyState';
import { useCoverFrame3DSection } from '../../../hooks/useCoverFrame3DSection';
import { faMagnifyingGlass } from '@fortawesome/free-solid-svg-icons';
import { SPELL_ICON } from '../../../config/consts';
import { useLanguage } from '../../../i18n';
import { useInfiniteList } from '../../../hooks/useInfiniteList';
import { useMarqueeSelect } from '../../../hooks/useMarqueeSelect';
import { useGridDeal } from '../../../hooks/useGridDeal';
import type { SelectionModifiers } from '../../../utils/listSelection';

export type GrimoireFilter = 'all' | 'local' | 'cloud';
export type GrimoireSpellFilter = 'all' | 'reading' | 'pdf' | 'unprocessed';

interface SpellListProps {
  query?: string;
  filter?: GrimoireFilter;
  docFilter?: GrimoireSpellFilter;
  selectionMode?: boolean;
  selectedIds?: string[];
  onToggleSelect?: (id: string) => void;
  onSelectableIdsChange?: (ids: string[]) => void;
  // How many spells the caster has in this list, whatever the search (0 while loading).
  onSpellCountChange?: (count: number) => void;
  // A file manager's gestures (see listSelection): a click on a card with Ctrl/⌘ or Shift,
  // a box dragged across the list's empty space (the cards it touches), and a click there.
  onItemModifiedClick?: (id: string, modifiers: SelectionModifiers) => void;
  onBoxStart?: (additive: boolean) => void;
  onBoxChange?: (hit: string[]) => void;
  onEmptyClick?: (additive: boolean) => void;
}

const GRIMOIRE_PAGE_SIZE = 12;

export const SpellList: React.FC<SpellListProps> = ({ query = '', filter = 'local', docFilter = 'all', selectionMode, selectedIds = [], onToggleSelect, onSelectableIdsChange, onSpellCountChange, onItemModifiedClick, onBoxStart, onBoxChange, onEmptyClick }) => {
  // A card click opens the spell's detail in a modal (the same one the player's cover
  // opens), where all of its actions live.
  const [detailSpellId, setDetailSpellId] = useState<string | null>(null);
  const [detailOrigin, setDetailOrigin] = useState<SpellDetailOrigin | null>(null);
  const { t } = useLanguage();
  const { userData, logged } = useAppSelector(state => state.session);
  const { spellId: activeDocId, listVersion, coverFrameChange } = useAppSelector(state => state.spellReader);
  const uploadQueue = useAppSelector(state => state.spellUpload.queue);
  const audioPlaying = useAppSelector(state => state.audioPlayer.isPlaying);
  const browserPlaying = useAppSelector(state => state.browserPlayer.isPlaying);
  const [documents, setDocuments] = useState<Spell[]>([]);
  // TCORE-90: which spells have an original PDF stored, fetched once per list load (a
  // single batch read) instead of reading a `pdf` field off each Spell record.
  const [pdfIds, setPdfIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);
  const sectionRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { box, onPointerDown } = useMarqueeSelect(listRef, {
    itemSelector: '[data-spell-id]',
    idOf: el => el.getAttribute('data-spell-id'),
    onStart: additive => onBoxStart?.(additive),
    onChange: hit => onBoxChange?.(hit),
    onEmptyClick: additive => onEmptyClick?.(additive),
  });

  const fetchLocal = async () => {
    // No session yet (it's still being read, the app's loader over the page): still loading,
    // not an empty list -- "No spells found" before knowing would flash under the loader.
    if (!logged) return;
    try {
      // No going back to the loading state on a refetch (isLoading starts true, for the
      // first load only): the skeleton replaces everything this renders, including the
      // open detail modal, which would close and reopen on every change saved from it.
      const [docs, ids] = await Promise.all([getSpellsFromDB(userData.id), getAllOriginalPdfIds()]);
      setDocuments(docs.sort((a: Spell, b: Spell) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
      setPdfIds(ids);
    } catch (error) {
      console.error('Failed to fetch local spells:', error);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    // 'all' and 'local' both read from IndexedDB for now.
    // When cloud is wired up: 'cloud' → API fetch, 'all' → merge both sources.
    if (filter !== 'cloud') fetchLocal();
    //eslint-disable-next-line
  }, [userData.id, filter, listVersion]);

  // A cover frame picked from the detail: applied to that card in place, no refetch.
  useEffect(() => {
    if (!coverFrameChange) return;
    const { spellId: changedId, coverFrameId } = coverFrameChange;
    setDocuments(prev => prev.map(doc => (doc.id === changedId ? { ...doc, coverFrameId } : doc)));
  }, [coverFrameChange]);

  const q = query.trim().toLowerCase();
  const byQuery = q ? documents.filter(d => d.title.toLowerCase().includes(q)) : documents;
  const filtered = byQuery.filter(d => {
    if (docFilter === 'reading') return (d.progress?.currentPage ?? 0) > 0;
    if (docFilter === 'pdf') return pdfIds.has(d.id);
    if (docFilter === 'unprocessed') return !(d.listedPages?.present ?? d.pagesContent);
    return true;
  });
  // A dozen at a time: whole rows at any column count (2, 3, 4 or 6), and few covers to read at
  // once; a screen with room for more keeps loading on its own until it's full.
  const { visible, hasMore, sentinelRef } = useInfiniteList(filtered, GRIMOIRE_PAGE_SIZE);

  // TCORE-124: gates 3D corners for this whole grid -- passed straight to each SpellCard
  // below as show3D. See useCoverFrame3DSection/useCoverFrame3DGate for the actual
  // conditions.
  const show3D = useCoverFrame3DSection(sectionRef);

  // The first time the cards show they're dealt onto the grid, in order (see useGridDeal).
  useGridDeal(sectionRef, !isLoading && visible.length > 0);

  // "Select all" (GrimoireLanding) needs every id matching the current search/tab, not
  // just the paginated `visible` subset -- kept in a ref so this doesn't re-run just
  // because the parent passed a new inline callback identity.
  const onSelectableIdsChangeRef = useRef(onSelectableIdsChange);
  onSelectableIdsChangeRef.current = onSelectableIdsChange;
  useEffect(() => {
    onSelectableIdsChangeRef.current?.(filtered.map(d => d.id));
    //eslint-disable-next-line
  }, [documents, query, docFilter, pdfIds]);
  const onSpellCountChangeRef = useRef(onSpellCountChange);
  onSpellCountChangeRef.current = onSpellCountChange;
  useEffect(() => { onSpellCountChangeRef.current?.(documents.length); }, [documents]);

  if (isLoading) return (
    <div className={s.container}>
      <div className={grid.grid}>
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className={grid.skeletonCard} data-testid="skeleton-card">
            <div className={`${grid.skeletonCover} ${grid.skeletonLine}`} />
            <div className={grid.skeletonFooter}>
              <div className={`${grid.skeletonLine} ${grid.skeletonTitle}`} />
              <div className={`${grid.skeletonLine} ${grid.skeletonTitleShort}`} />
              <div className={`${grid.skeletonLine} ${grid.skeletonDate}`} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
  if (documents.length === 0) return (
    <EmptyState
      testId="spell-list-empty"
      icon={SPELL_ICON}
      message={filter === 'local' ? t.spell.noLocalSpells : t.spell.noSpells}
    />
  );
  if (filtered.length === 0) return (
    <EmptyState testId="spell-list-no-results" icon={faMagnifyingGlass} message={t.spell.noSpells} />
  );

  return (
    <>
      <div
        ref={listRef}
        data-testid="spell-list"
        className={`${s.container} ${s.selectable}`}
        onPointerDown={onBoxStart ? onPointerDown : undefined}
      >
        <div className={grid.grid} ref={sectionRef}>
          {visible.map((doc) => {
            const uploadJob = uploadQueue.find(j => j.targetDocId === doc.id && (j.status === 'queued' || j.status === 'processing')) ?? null;
            return (
              <SpellCard
                key={doc.id}
                doc={doc}
                onClick={(origin) => { setDetailOrigin(origin ?? null); setDetailSpellId(doc.id); }}
                lifted={detailSpellId === doc.id && !!detailOrigin}
                isActive={activeDocId === doc.id}
                isPlaying={activeDocId === doc.id && (audioPlaying || browserPlaying)}
                uploadJob={uploadJob}
                selectionMode={selectionMode}
                selected={selectedIds.includes(doc.id)}
                onToggleSelect={() => onToggleSelect?.(doc.id)}
                onModifiedClick={onItemModifiedClick ? (modifiers) => onItemModifiedClick(doc.id, modifiers) : undefined}
                show3D={show3D}
              />
            );
          })}
        </div>
        {hasMore && <div ref={sentinelRef} data-testid="spell-list-sentinel" className={grid.sentinel} />}
        {box && (
          <div
            data-testid="spell-list-marquee"
            className={s.marquee}
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
          />
        )}
      </div>
      <SpellDetailModal spellId={detailSpellId} show={detailSpellId !== null} origin={detailOrigin} onClose={() => { setDetailSpellId(null); setDetailOrigin(null); }} />
    </>
  );
};

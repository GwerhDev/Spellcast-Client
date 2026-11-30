import { useEffect, useMemo, useRef, useState } from 'react';

const DEFAULT_PAGE_SIZE = 20;

const sameItems = <T,>(a: T[], b: T[]) => a === b || (a.length === b.length && a.every((item, i) => item === b[i]));

// Renders `items` progressively instead of all at once: `sentinelRef` should be
// attached to a marker element after the last rendered item. IntersectionObserver
// grows the visible slice by one page once that marker scrolls into view, so cards
// (and whatever they mount per-item, e.g. cover object URLs) only get created as the
// user actually scrolls to them (TCORE-80).
export const useInfiniteList = <T,>(items: T[], pageSize: number = DEFAULT_PAGE_SIZE) => {
  const [visibleCount, setVisibleCount] = useState(pageSize);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Back to one page when the list itself changes (a new filter, search or fetch), so a shorter
  // result doesn't stay stuck showing a stale, larger slice. Compared by its items, not by the
  // array: a caller filtering inline hands a new array with the same items on every render, and
  // resetting on that would undo every page the moment it was loaded.
  const shown = useRef({ items, pageSize });
  useEffect(() => {
    const prev = shown.current;
    shown.current = { items, pageSize };
    if (prev.pageSize === pageSize && sameItems(prev.items, items)) return;
    setVisibleCount(pageSize);
  }, [items, pageSize]);

  // Observed anew each time a page is added: an observer only reports a change, so a sentinel
  // still in view after a page grows (a tall screen, a short page) would otherwise never load
  // the next one. Observing it again reports at once whether it's still in view.
  const hasMore = visibleCount < items.length;
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore) return;

    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) {
        setVisibleCount((count) => Math.min(count + pageSize, items.length));
      }
    }, { rootMargin: '200px' });

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [items.length, pageSize, visibleCount, hasMore]);

  const visible = useMemo(() => items.slice(0, visibleCount), [items, visibleCount]);

  return { visible, hasMore, sentinelRef };
};

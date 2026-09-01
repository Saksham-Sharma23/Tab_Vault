import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Renders only the rows that are actually on screen.
 *
 * A vault built for hundreds of tabs was rendering every item in every group at once, each
 * with its own favicon `<img>`. At a few thousand links that is a few thousand DOM nodes and
 * a few thousand image slots — the extension whose entire purpose is to give memory back was
 * one of the heavier pages in the browser.
 *
 * Deliberately a fixed-height windowing hook rather than a measuring one: every row in this
 * app is the same height, so the arithmetic stays trivial and needs no dependency.
 */

export interface VirtualWindow {
  /** First index to render. */
  start: number;
  /** One past the last index to render. */
  end: number;
  /** Spacer height above the rendered rows. */
  padTop: number;
  /** Spacer height below the rendered rows. */
  padBottom: number;
}

export interface VirtualListOptions {
  count: number;
  rowHeight: number;
  /** Rows to render beyond the viewport, so scrolling does not flash empty space. */
  overscan?: number;
  /**
   * Below this many rows, windowing costs more than it saves and is skipped entirely —
   * which also keeps small groups fully present for in-page find.
   */
  threshold?: number;
}

export function useVirtualList(
  options: VirtualListOptions,
): { ref: (node: HTMLElement | null) => void; window: VirtualWindow; virtualized: boolean } {
  const { count, rowHeight, overscan = 6, threshold = 40 } = options;

  const nodeRef = useRef<HTMLElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);

  const virtualized = count > threshold;

  // A callback ref, so the listener attaches the moment the element exists rather than a
  // render later.
  const ref = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node;
    if (node) setViewport(node.clientHeight);
  }, []);

  useEffect(() => {
    const node = nodeRef.current;
    if (!node || !virtualized) return;

    let frame = 0;
    const onScroll = () => {
      // Coalesce to one update per frame; scroll fires far faster than React can usefully
      // re-render.
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setScrollTop(node.scrollTop);
      });
    };

    const onResize = () => setViewport(node.clientHeight);

    setViewport(node.clientHeight);
    node.addEventListener('scroll', onScroll, { passive: true });

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    observer?.observe(node);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      node.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [virtualized]);

  if (!virtualized) {
    return { ref, window: { start: 0, end: count, padTop: 0, padBottom: 0 }, virtualized };
  }

  // A viewport of 0 means the element has not been measured yet. Render a screenful rather
  // than nothing, so the first paint is not empty.
  const height = viewport || 600;
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const visible = Math.ceil(height / rowHeight) + overscan * 2;
  const last = Math.min(count, first + visible);

  return {
    ref,
    window: {
      start: first,
      end: last,
      padTop: first * rowHeight,
      padBottom: Math.max(0, (count - last) * rowHeight),
    },
    virtualized,
  };
}

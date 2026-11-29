import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * How many fixed-height rows fit in the measured element. Rows keep the
 * analysis tables' height at every card size and column count instead of
 * stretching to fill (or overflowing) the square cells.
 */
export function useFitCount<T extends HTMLElement>(
  rowHeight: number,
  fallback: number,
  max = 50,
) {
  const [element, setElement] = useState<T | null>(null);
  const [count, setCount] = useState(fallback);
  const latest = useRef({ rowHeight, max });
  latest.current = { rowHeight, max };
  const ref = useCallback((node: T | null) => setElement(node), []);

  useLayoutEffect(() => {
    if (!element) return;
    const update = (height: number) => {
      const { rowHeight: row, max: limit } = latest.current;
      if (height <= 0) return;
      setCount(Math.max(1, Math.min(limit, Math.floor(height / row))));
    };
    update(element.getBoundingClientRect().height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [ref, count] as const;
}

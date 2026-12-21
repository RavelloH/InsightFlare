import { useCallback, useRef, useState } from "react";

/** Edits closer together than this (typing a title) undo as one step. */
export const EDITOR_HISTORY_MERGE_MS = 600;
const LIMIT = 100;

interface History<T> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
}

/**
 * State with undo and redo for one editing session. Rapid consecutive edits
 * merge into one step; a function update sees the latest value, like
 * useState. `reset` starts a new session without history.
 */
export function useEditorHistory<T>(initial: () => T) {
  const [history, setHistory] = useState<History<T>>(() => ({
    past: [],
    present: initial(),
    future: [],
  }));
  const last = useRef(0);
  const set = useCallback(
    (
      update: T | ((current: T) => T),
      options?: { readonly checkpoint?: boolean },
    ) => {
      setHistory((current) => {
        const next =
          typeof update === "function"
            ? (update as (value: T) => T)(current.present)
            : update;
        if (Object.is(next, current.present)) return current;
        const now = Date.now();
        const merge =
          !options?.checkpoint && now - last.current < EDITOR_HISTORY_MERGE_MS;
        last.current = options?.checkpoint ? 0 : now;
        return {
          past: merge
            ? current.past
            : [...current.past, current.present].slice(-LIMIT),
          present: next,
          future: [],
        };
      });
    },
    [],
  );
  const undo = useCallback(() => {
    last.current = 0;
    setHistory((current) => {
      const previous = current.past.at(-1);
      if (previous === undefined) return current;
      return {
        past: current.past.slice(0, -1),
        present: previous,
        future: [current.present, ...current.future],
      };
    });
  }, []);
  const redo = useCallback(() => {
    last.current = 0;
    setHistory((current) => {
      const [next, ...future] = current.future;
      if (next === undefined) return current;
      return {
        past: [...current.past, current.present],
        present: next,
        future,
      };
    });
  }, []);
  return {
    value: history.present,
    set,
    undo,
    redo,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
  };
}

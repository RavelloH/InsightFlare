import { useCallback, useState } from "react";

/** Edits closer together than this (typing a title) undo as one step. */
export const EDITOR_HISTORY_MERGE_MS = 600;
const LIMIT = 100;

interface History<T> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
  /** When the last edit that a later one may join was made. */
  readonly editedAt: number;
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
    editedAt: 0,
  }));
  const set = useCallback(
    (
      update: T | ((current: T) => T),
      options?: { readonly checkpoint?: boolean },
    ) => {
      const now = Date.now();
      setHistory((current) => {
        const next =
          typeof update === "function"
            ? (update as (value: T) => T)(current.present)
            : update;
        if (Object.is(next, current.present)) return current;
        const merge =
          !options?.checkpoint &&
          now - current.editedAt < EDITOR_HISTORY_MERGE_MS;
        return {
          past: merge
            ? current.past
            : [...current.past, current.present].slice(-LIMIT),
          present: next,
          future: [],
          editedAt: options?.checkpoint ? 0 : now,
        };
      });
    },
    [],
  );
  const undo = useCallback(() => {
    setHistory((current) => {
      const previous = current.past.at(-1);
      if (previous === undefined) return current;
      return {
        past: current.past.slice(0, -1),
        present: previous,
        future: [current.present, ...current.future],
        editedAt: 0,
      };
    });
  }, []);
  const redo = useCallback(() => {
    setHistory((current) => {
      const [next, ...future] = current.future;
      if (next === undefined) return current;
      return {
        past: [...current.past, current.present],
        present: next,
        future,
        editedAt: 0,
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

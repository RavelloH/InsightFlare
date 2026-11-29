/**
 * Undo/redo for the dashboard draft. Every change to a non-null draft is one
 * step; entering or leaving edit mode (null) clears the history.
 */
export interface DraftHistory<T> {
  readonly past: readonly T[];
  readonly present: T | null;
  readonly future: readonly T[];
}

/** Bounded so a long session never grows memory without limit. */
export const DRAFT_HISTORY_LIMIT = 50;

export type DraftHistoryAction<T> =
  | { readonly type: "set"; readonly next: T | null }
  | {
      readonly type: "update";
      readonly update: (current: T | null) => T | null;
    }
  | { readonly type: "undo" }
  | { readonly type: "redo" };

export function emptyDraftHistory<T>(present: T | null): DraftHistory<T> {
  return { past: [], present, future: [] };
}

export function draftHistoryReducer<T>(
  state: DraftHistory<T>,
  action: DraftHistoryAction<T>,
): DraftHistory<T> {
  switch (action.type) {
    case "update":
      return draftHistoryReducer(state, {
        type: "set",
        next: action.update(state.present),
      });
    case "set": {
      if (action.next === state.present) return state;
      if (action.next === null || state.present === null)
        return emptyDraftHistory(action.next);
      return {
        past: [...state.past, state.present].slice(-DRAFT_HISTORY_LIMIT),
        present: action.next,
        future: [],
      };
    }
    case "undo": {
      const previous = state.past.at(-1);
      if (previous === undefined || state.present === null) return state;
      return {
        past: state.past.slice(0, -1),
        present: previous,
        future: [state.present, ...state.future],
      };
    }
    case "redo": {
      const [next, ...rest] = state.future;
      if (next === undefined || state.present === null) return state;
      return {
        past: [...state.past, state.present],
        present: next,
        future: rest,
      };
    }
  }
}

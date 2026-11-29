import { describe, expect, it } from "vitest";

import {
  DRAFT_HISTORY_LIMIT,
  draftHistoryReducer,
  emptyDraftHistory,
} from "@/lib/custom-dashboards/editor/history";

describe("draftHistoryReducer", () => {
  it("records each change and walks back and forth", () => {
    let state = emptyDraftHistory<string>("a");
    state = draftHistoryReducer(state, { type: "set", next: "b" });
    state = draftHistoryReducer(state, { type: "set", next: "c" });
    expect(state).toEqual({ past: ["a", "b"], present: "c", future: [] });

    state = draftHistoryReducer(state, { type: "undo" });
    expect(state).toEqual({ past: ["a"], present: "b", future: ["c"] });
    state = draftHistoryReducer(state, { type: "redo" });
    expect(state).toEqual({ past: ["a", "b"], present: "c", future: [] });
  });

  it("drops the redo branch on a new change", () => {
    let state = emptyDraftHistory<string>("a");
    state = draftHistoryReducer(state, { type: "set", next: "b" });
    state = draftHistoryReducer(state, { type: "undo" });
    state = draftHistoryReducer(state, { type: "set", next: "x" });
    expect(state).toEqual({ past: ["a"], present: "x", future: [] });
  });

  it("ignores no-op updates and empty undo/redo", () => {
    const state = emptyDraftHistory<string>("a");
    expect(draftHistoryReducer(state, { type: "set", next: "a" })).toBe(state);
    expect(draftHistoryReducer(state, { type: "undo" })).toBe(state);
    expect(draftHistoryReducer(state, { type: "redo" })).toBe(state);
  });

  it("clears history when entering or leaving edit mode", () => {
    let state = emptyDraftHistory<string>(null);
    state = draftHistoryReducer(state, { type: "set", next: "a" });
    expect(state).toEqual({ past: [], present: "a", future: [] });
    state = draftHistoryReducer(state, { type: "set", next: "b" });
    state = draftHistoryReducer(state, { type: "set", next: null });
    expect(state).toEqual({ past: [], present: null, future: [] });
    expect(draftHistoryReducer(state, { type: "undo" })).toBe(state);
  });

  it("applies functional updates against the latest draft", () => {
    let state = emptyDraftHistory<string>("a");
    state = draftHistoryReducer(state, {
      type: "update",
      update: (current) => `${current}b`,
    });
    expect(state).toEqual({ past: ["a"], present: "ab", future: [] });
  });

  it("keeps a bounded number of steps", () => {
    let state = emptyDraftHistory<number>(0);
    for (let index = 1; index <= DRAFT_HISTORY_LIMIT + 10; index += 1)
      state = draftHistoryReducer(state, { type: "set", next: index });
    expect(state.past).toHaveLength(DRAFT_HISTORY_LIMIT);
    expect(state.past[0]).toBe(10);
  });
});

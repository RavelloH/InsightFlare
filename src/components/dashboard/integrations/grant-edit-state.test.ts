import { describe, expect, it } from "vitest";

import { demoGrantEditState, grantSelectionExpands } from "./grant-edit-state";
import type { Selection } from "./grant-selection-editor";

const base = "analytics:read";
const wide = base + " analysis:read";
const expanded = wide + " analysis:write";
const teamForSite = (id: string) =>
  id === "a" || id === "b" ? "one" : id === "c" ? "two" : undefined;
const make = (
  scope: string,
  mode: Selection["access"]["mode"],
  ...ids: string[]
) => ({ scope, access: { mode, ids } }) satisfies Selection;

describe("Demo OAuth grant edit preview", () => {
  it("shrinks immediately while retaining the original ceiling for restoration", () => {
    const ceiling = make(wide, "teams", "one");
    const reduced = make(base, "sites", "a");
    expect(grantSelectionExpands(ceiling, reduced, teamForSite)).toBe(false);
    expect(demoGrantEditState(ceiling, reduced, teamForSite)).toEqual({
      effective: reduced,
      reauthorization: { scope: [], access: false },
    });
    expect(grantSelectionExpands(reduced, ceiling, teamForSite)).toBe(true);
    expect(demoGrantEditState(ceiling, ceiling, teamForSite)).toEqual({
      effective: ceiling,
      reauthorization: { scope: [], access: false },
    });
  });

  it("retains the old effective scopes and resources when wider choices are saved", () => {
    const ceiling = make(wide, "sites", "a", "b");
    const next = make(expanded, "teams", "one", "two");
    expect(demoGrantEditState(ceiling, next, teamForSite)).toEqual({
      effective: ceiling,
      reauthorization: { scope: ["analysis:write"], access: true },
    });
  });

  it("keeps a disjoint explicit resource selection empty rather than interpreting it as all", () => {
    const ceiling = make(wide, "teams", "one");
    const selected = make(wide, "sites", "c", "unknown");
    expect(demoGrantEditState(ceiling, selected, teamForSite)).toEqual({
      effective: make(wide, "sites"),
      reauthorization: { scope: [], access: true },
    });
  });

  it("handles all as a broad intent rather than an empty explicit selection", () => {
    const ceiling = make(base, "teams", "one");
    const selected = make(base, "all");
    expect(grantSelectionExpands(ceiling, selected, teamForSite)).toBe(true);
    expect(demoGrantEditState(ceiling, selected, teamForSite)).toEqual({
      effective: ceiling,
      reauthorization: { scope: [], access: true },
    });
    expect(grantSelectionExpands(selected, ceiling, teamForSite)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import { grantSelectionExpands } from "./grant-edit-state";
import type { Selection } from "./grant-selection-editor";

const siteTeam = (id: string) =>
  ({ a: "t1", b: "t1", c: "t2" })[id as "a" | "b" | "c"];
const make = (
  mode: Selection["access"]["mode"],
  ids: string[],
  scope = "analytics:read",
): Selection => ({ access: { mode, ids }, scope });

describe("dynamic grant edit confirmation", () => {
  it("requires confirmation for new scopes or resources, not reductions", () => {
    expect(
      grantSelectionExpands(
        make("sites", ["a"]),
        make("sites", ["a", "b"]),
        siteTeam,
      ),
    ).toBe(true);
    expect(
      grantSelectionExpands(
        make("teams", ["t1"]),
        make("sites", ["a"]),
        siteTeam,
      ),
    ).toBe(false);
    expect(
      grantSelectionExpands(make("sites", ["a"]), make("sites", []), siteTeam),
    ).toBe(false);
    expect(
      grantSelectionExpands(
        make("sites", ["a"]),
        make("sites", ["a"], "analytics:read analysis:read"),
        siteTeam,
      ),
    ).toBe(true);
    expect(
      grantSelectionExpands(make("sites", ["a"]), make("all", []), siteTeam),
    ).toBe(true);
  });
});

import { describe, expect, it } from "vitest";

import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { explore, fixed } from "@/lib/custom-dashboards/presets/recipes";
import { canvasQueryIssue } from "@/lib/custom-dashboards/query/canvas-query-issue";

const site = { type: "site", siteId: "site" } as const;
const team = { type: "team", teamId: "team" } as const;
const issueOf = (query: object) => {
  const issue = canvasQueryIssue(query as DashboardQueryV2);
  return issue && `${issue.path.join(".")}: ${issue.suggestion}`;
};

describe("canvasQueryIssue", () => {
  it("takes what can be read", () => {
    expect(
      issueOf(explore("q", site, "visit", { context: { filterDsl: "" } })),
    ).toBeNull();
    expect(
      issueOf(
        fixed("q", site, "traffic.views", "category-series", {
          semanticParams: { dimension: "page.path" },
        }),
      ),
    ).toBeNull();
    expect(
      issueOf(
        fixed("q", site, "goal.total", "scalar", {
          sourceParams: { goalId: "goal" },
        }),
      ),
    ).toBeNull();
  });

  it.each([
    [
      explore("q", site, "visit", { context: { filterDsl: "a b" } }),
      'context.filterDsl: The filter "a b" is not valid.',
    ],
    [
      fixed("q", site, "traffic.nope", "scalar"),
      'definitionId: There is no definition "traffic.nope". For scalar: traffic.',
    ],
    [
      fixed("q", site, "traffic.views", "steps" as "scalar"),
      "shape: traffic.views has no steps for a site source. It has: ",
    ],
    [
      fixed("q", team, "funnel.steps", "funnel" as "scalar"),
      "shape: funnel.steps cannot be read for a team source.",
    ],
    [
      fixed("q", site, "traffic.views", "category-series", {
        semanticParams: { dimension: "colour" },
      }),
      'semanticParams.dimension: traffic.views cannot be grouped by "colour". It can by: page.path',
    ],
    [
      fixed("q", site, "traffic.views", "category-series"),
      "semanticParams.dimension: traffic.views cannot be grouped by nothing.",
    ],
    [
      fixed("q", site, "goal.total", "scalar", {
        sourceParams: { goalId: " " },
      }),
      "sourceParams.goalId: goal.total needs the id of a goal.",
    ],
  ])("says what is wrong %#", (query, message) => {
    expect(issueOf(query)).toContain(message);
  });
});

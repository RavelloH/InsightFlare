import { describe, expect, it } from "vitest";

import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import { OFFICIAL_ANALYSES } from "@/lib/custom-dashboards/presets/official-analyses";
import { instantiateOfficialAnalysis } from "@/lib/custom-dashboards/presets/official-analyses";

import { readDemoCanvasCardData } from "./canvas-card-data";

const nowMs = Date.parse("2026-06-15T12:00:00Z");

describe("Demo system reports", () => {
  it.each(OFFICIAL_ANALYSES)(
    "has data for every card of $id",
    async ({ id }) => {
      for (const siteId of ["demo-site-001", "demo-site-002"]) {
        const config = instantiateOfficialAnalysis({
          id,
          siteId,
          label: (card) => card,
        });
        const empty: string[] = [];
        for (const card of config.cards) {
          const result = await readDemoCanvasCardData({
            config,
            card,
            nowMs,
            timeRange: {
              kind: "absolute",
              from: "2026-05-16T12:00:00Z",
              to: "2026-06-15T12:00:00Z",
              timeZone: "UTC",
            },
          });
          const failed = result.queries.filter((q) => q.status === "error");
          if (failed.length || !result.datasets.some((d) => d.rows.length))
            empty.push(card.id + " " + JSON.stringify(failed));
        }
        expect(empty).toEqual([]);
      }
    },
    120_000,
  );
});

describe("official analysis layout", () => {
  it.each(OFFICIAL_ANALYSES.map(({ id }) => id))(
    "%s leaves no hole in the six-column grid",
    (id) => {
      const { layout } = instantiateOfficialAnalysis({
        id,
        siteId: "site",
        label: (card) => card,
      });
      const solved = solveLayout(layout.items, 6);
      const covered = solved.placements.reduce(
        (cells, card) => cells + card.columns * card.rows,
        0,
      );
      expect(covered).toBe(solved.rows * 6);
    },
  );
});

// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  blankCanvasCard,
  newVisual,
} from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import {
  hasCanvasScaffold,
  scaffoldCanvasCard,
} from "@/components/dashboard/custom-dashboards/canvas-editor-scaffold";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESET_IDS,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { CANVAS_FIXTURE_SITE_ID } from "@/lib/custom-dashboards/demo/canvas-showcase-helpers";
import {
  canvasSchemaResolvers,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

const NOW = Date.parse("2026-12-16T16:00:00Z");
const site = CANVAS_FIXTURE_SITE_ID;
/** Charts whose data only the user can name. */
const WITHOUT_SCAFFOLD: readonly PresetId[] = ["histogram-2d", "funnel"];
/** Numbers only the user knows: a meter's target or range. */
const USER_NUMBERS = new Set(["bindings.target", "options.range"]);

const bindings = (card: DashboardCardV2) =>
  card.visualization.mode === "preset" ? card.visualization.bindings : {};
const field = (card: DashboardCardV2, role: string) =>
  bindings(card)[role]?.map((ref) => ref.fieldId);

describe("chart scaffolds", () => {
  it("give every chart data that fits it, preferring fixed reports", async () => {
    for (const id of P3_PRESET_IDS) {
      const next = scaffoldCanvasCard(blankCanvasCard(), id, { siteId: site });
      expect(Boolean(next), id).toBe(!WITHOUT_SCAFFOLD.includes(id));
      expect(hasCanvasScaffold(id), id).toBe(Boolean(next));
      if (!next) continue;
      expect(dashboardCardV2Schema.safeParse(next).success, id).toBe(true);
      const size = getCanvasPreset(id)!.defaultSize;
      const resolvers = canvasSchemaResolvers(inferCanvasCardSchema(next));
      const compiled = compileCanvasVisualization(
        next.visualization,
        size,
        resolvers.field,
        resolvers.kind,
      );
      const issues = compiled.ok
        ? []
        : compiled.issues
            .map((issue) => issue.path.join("."))
            .filter((path) => !USER_NUMBERS.has(path));
      expect([id, issues]).toEqual([id, []]);
      // The starting data really reads.
      const config = dashboardConfigV2Schema.parse({
        version: 2,
        defaults: { range: { preset: "7d" } },
        cards: [{ ...next, id: "card" }],
        layout: { baseColumns: 6, items: [{ cardId: "card", size }] },
      });
      const read = await readDemoCanvasCardData({
        config,
        card: config.cards[0]!,
        nowMs: NOW,
      });
      expect([
        id,
        read.status,
        read.transformIssues,
        read.queries.map((q) => q.status),
      ]).toEqual([
        id,
        expect.not.stringMatching(/error|unavailable/),
        [],
        next.queries.map(() => "ok"),
      ]);
    }
  }, 120_000);

  it("reads fixed reports where they exist", () => {
    for (const id of [
      "metric",
      "line",
      "category-bar",
      "donut",
      "geo-map",
      "heatmap",
    ] as const)
      expect(
        scaffoldCanvasCard(blankCanvasCard(), id, { siteId: site })?.queries[0]
          ?.kind,
        id,
      ).toBe("fixed");
    expect(
      scaffoldCanvasCard(blankCanvasCard(), "funnel", {
        siteId: site,
        funnelId: "f1",
      })?.queries[0],
    ).toMatchObject({ kind: "fixed", sourceParams: { funnelId: "f1" } });
  });

  it("binds roles by meaning, not by column order", () => {
    const make = (id: PresetId) =>
      scaffoldCanvasCard(blankCanvasCard(), id, { siteId: site })!;
    const box = make("box-plot");
    expect(
      ["lower", "q1", "median", "q3", "upper"].map((role) => field(box, role)),
    ).toEqual([
      ["duration_lower"],
      ["duration_q1"],
      ["duration_median"],
      ["duration_q3"],
      ["duration_upper"],
    ]);
    expect(field(make("histogram"), "bin")).toEqual(["duration_bin"]);
    expect(field(make("histogram"), "frequency")).toEqual([
      "duration_frequency",
    ]);
    const band = make("range-band");
    expect([field(band, "lower"), field(band, "upper")]).toEqual([
      ["lower"],
      ["upper"],
    ]);
    // Transform outputs are preferred over the raw query.
    const diverging = make("diverging-bar");
    const step = diverging.transforms[0]!.id;
    expect(bindings(diverging).signedValue).toEqual([
      { datasetId: step, fieldId: "signedValue" },
    ]);
    expect(bindings(make("bump")).rank?.[0]?.fieldId).toBe("rank");
    expect(field(make("heatmap"), "x")).toEqual(["x"]);
  });

  it("keeps examples on events for cards that read events", () => {
    const visits = scaffoldCanvasCard(blankCanvasCard(), "line", {
      siteId: site,
    })!;
    const events = scaffoldCanvasCard(blankCanvasCard(), "line", {
      siteId: site,
      fact: "event",
    })!;
    expect(events.queries[0]).toMatchObject({
      kind: "explore",
      definition: {
        source: "event",
        measures: [{ operation: "count", entity: "event" }],
        dimensions: [{ field: { kind: "event", field: "occurredAt" } }],
        interval: "day",
      },
    });
    expect(Object.keys(bindings(events)).sort()).toEqual(
      Object.keys(bindings(visits)).sort(),
    );
  });

  it("keeps the chart's own options when re-applied", () => {
    const styled = {
      ...blankCanvasCard(),
      visualization: { ...newVisual("line"), options: { legend: "hide" } },
    } as DashboardCardV2;
    expect(
      scaffoldCanvasCard(styled, "line", { siteId: site })?.visualization,
    ).toMatchObject({ options: { legend: "hide" } });
  });
});

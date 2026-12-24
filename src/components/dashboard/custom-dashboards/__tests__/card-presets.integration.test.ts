// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { canvasReadyStatus } from "@/components/dashboard/custom-dashboards/canvas-render";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { readDatasetValue } from "@/lib/analytics/dataset";
import {
  dashboardSources,
  presetAnswers,
  SOURCES,
} from "@/lib/custom-dashboards/presets/__tests__/answers";
import {
  openPresetDatabase,
  readPresetCard,
  REPORT,
} from "@/lib/custom-dashboards/presets/__tests__/real-data";
import {
  CARD_PRESETS,
  getCardPreset,
} from "@/lib/custom-dashboards/presets/cards";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import type { CardPresetValues } from "@/lib/custom-dashboards/presets/types";
import type { Env } from "@/lib/edge/types";

let db: DatabaseSync;
let env: Env;
beforeAll(() => {
  ({ db, env } = openPresetDatabase());
});
afterAll(() => db.close());

/** Read from live connections, which this database does not hold. */
const LIVE = new Set(["online-now"]);

describe("card presets over real data", () => {
  it.each(
    CARD_PRESETS.filter(({ id }) => !LIVE.has(id)).map(
      (preset) => [preset.id, preset] as const,
    ),
  )("%s reads and draws for every answer it offers", async (_, preset) => {
    for (const values of presetAnswers(preset)) {
      const built = instantiateCardPreset(preset, values, {
        title: preset.id,
        source: (source) => source.type,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const read = await readPresetCard(env, built.card, built.size);
      const at = JSON.stringify(values);
      expect(read.transformIssues, at).toEqual([]);
      expect(
        read.queries.filter(({ status }) => status !== "ok"),
        at,
      ).toEqual([]);
      const model = buildCanvasViewModel(
        built.card.visualization,
        read.datasets,
        read.referenceDatasets,
        built.size,
      );
      expect(model.issues, at).toEqual([]);
      expect(canvasReadyStatus(model, read.datasets), at).toBe("ready");
    }
  });
});

describe("card presets over a site nobody has visited", () => {
  let blank: ReturnType<typeof openPresetDatabase>;
  beforeAll(() => {
    blank = openPresetDatabase();
    blank.db.exec(
      "PRAGMA foreign_keys=OFF; DELETE FROM events; DELETE FROM visits;",
    );
  });
  afterAll(() => blank.db.close());

  it.each(
    CARD_PRESETS.filter(({ id }) => !LIVE.has(id)).map(
      (preset) => [preset.id, preset] as const,
    ),
  )("%s says so rather than failing", async (_, preset) => {
    for (const values of presetAnswers(preset)) {
      const built = instantiateCardPreset(preset, values, { title: preset.id });
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const read = await readPresetCard(blank.env, built.card, built.size);
      const at = JSON.stringify(values);
      expect(read.transformIssues, at).toEqual([]);
      const model = buildCanvasViewModel(
        built.card.visualization,
        read.datasets,
        read.referenceDatasets,
        built.size,
      );
      expect(canvasReadyStatus(model, read.datasets), at).not.toBe("error");
    }
  });
});

describe("dashboard presets over real data", () => {
  it.each(DASHBOARD_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s reads and draws every card from every source",
    async (_, preset) => {
      for (const sources of dashboardSources(preset)) {
        const built = instantiateDashboardPreset(preset, sources, {
          cards: {},
          titles: {},
        });
        if (!built.ok) throw new Error(JSON.stringify(built.issues));
        const { cards, layout } = built.config;
        for (const [index, card] of cards.entries()) {
          if (LIVE.has(preset.cards[index]!.preset)) continue;
          const at = `${preset.cards[index]!.preset} ${JSON.stringify(sources)}`;
          const { size } = layout.items[index]!;
          const read = await readPresetCard(env, card, size);
          expect(
            read.queries.filter(({ status }) => status !== "ok"),
            at,
          ).toEqual([]);
          const model = buildCanvasViewModel(
            card.visualization,
            read.datasets,
            read.referenceDatasets,
            size,
          );
          expect(model.issues, at).toEqual([]);
          expect(canvasReadyStatus(model, read.datasets), at).toBe("ready");
        }
      }
    },
    60_000,
  );
});

/** What a preset's card shows: one row of bound values per data row. */
async function shown(id: string, answers: CardPresetValues, role = "value") {
  const built = instantiateCardPreset(getCardPreset(id)!, answers, {
    title: id,
  });
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  const read = await readPresetCard(env, built.card, built.size);
  const { visualization } = built.card;
  if (visualization.mode !== "preset") throw new Error("Expected a preset");
  const refs = visualization.bindings[role] ?? [];
  const table = read.datasets.find((d) => d.id === refs[0]?.datasetId);
  if (table?.kind !== "table") throw new Error("Expected a table");
  return table.rows.map((row) =>
    refs.map(({ fieldId }) => {
      const value = readDatasetValue(row, fieldId);
      return value.kind === "value" ? value.value : null;
    }),
  );
}

/** Facts of the report window, straight from the stored rows. */
const VISITS = `(SELECT * FROM visits
  WHERE started_at>=${REPORT.from} AND started_at<${REPORT.to})`;
const EVENTS = `(SELECT * FROM events
  WHERE occurred_at>=${REPORT.from} AND occurred_at<${REPORT.to})`;
const facts = (sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => Object.values(row) as number[]);

describe("card preset figures against the stored rows", () => {
  const MEMBERS = {
    site: "site_id='site-a'",
    sites: "1",
    team: "1",
  } as const;
  const FIGURES = {
    "traffic.views": "count(*)",
    "traffic.visitors": "count(DISTINCT visitor_id)",
    "traffic.sessions": "count(DISTINCT session_id)",
    // Reports round a session's time to the millisecond; Explore does not.
    "traffic.avg-duration":
      "round(sum(duration_ms)*1.0/count(DISTINCT session_id))",
    "traffic.views-per-session": "count(*)*1.0/count(DISTINCT session_id)",
    "traffic.bounce-rate": `(SELECT avg(n=1) FROM (SELECT count(*) AS n
      FROM ${VISITS} WHERE $members GROUP BY session_id))`,
  } as const;
  it.each(["site", "sites", "team"] as const)(
    "measures traffic of a %s",
    async (kind) => {
      for (const [metric, sql] of Object.entries(FIGURES)) {
        const [[value]] = (await shown("traffic-kpi", {
          source: SOURCES[kind],
          metric,
        })) as [[number]];
        const [[expected]] = facts(
          `SELECT ${sql.replace("$members", MEMBERS[kind])} AS v
          FROM ${VISITS} WHERE ${MEMBERS[kind]}`,
        ) as [[number]];
        expect(
          metric === "traffic.avg-duration" ? Math.round(value) : value,
          metric,
        ).toBeCloseTo(expected, 9);
      }
    },
  );

  it("ranks sites by their views", async () => {
    const sites = await shown(
      "site-ranking",
      { source: SOURCES.team, metric: "traffic.views" },
      "measures",
    );
    expect(sites.flat()).toEqual(
      facts(`SELECT count(*) AS n FROM ${VISITS}
        GROUP BY site_id ORDER BY n DESC`).flat(),
    );
  });

  it("shares participation and conversion over visitors and sessions", async () => {
    const source = SOURCES.site;
    const [[share]] = (await shown("event-participation", { source })) as [
      [number],
    ];
    const [[expected]] = facts(`SELECT
      (SELECT count(DISTINCT v.visitor_id) FROM ${EVENTS} e
        JOIN visits v ON v.visit_id=e.visit_id AND v.site_pk=e.site_pk)*1.0/
      (SELECT count(DISTINCT visitor_id) FROM ${VISITS}
        WHERE site_id='site-a') AS v`) as [[number]];
    expect(share).toBeCloseTo(expected, 9);
  });

  it("reduces an event property", async () => {
    const [figures] = (await shown(
      "property-statistics",
      { source: SOURCES.site, event: "custom:signup", property: "/property" },
      "values",
    )) as [number[]];
    const values = facts(`SELECT json_extract(properties_json,'$.property') AS v
      FROM ${EVENTS} ORDER BY v`).flat();
    const sum = values.reduce((total, value) => total + value, 0);
    const at = (q: number) => {
      const position = (values.length - 1) * q;
      const low = values[Math.floor(position)]!;
      return low + (values[Math.ceil(position)]! - low) * (position % 1);
    };
    expect(values.length).toBeGreaterThan(20);
    for (const [index, expected] of [
      sum,
      sum / values.length,
      at(0.5),
      at(0.9),
    ].entries())
      expect(Number(figures[index]), String(index)).toBeCloseTo(expected, 6);
  });

  it("weighs a week's reading time by its views", async () => {
    for (const kind of ["site", "sites"] as const) {
      const weeks = await shown("weighted-read-time", {
        source: SOURCES[kind],
      });
      // Monday-based weeks in the report's time zone.
      const expected = facts(`SELECT avg(duration_ms) AS v FROM ${VISITS}
        WHERE ${MEMBERS[kind]}
        GROUP BY date(started_at/1000,'unixepoch','weekday 0','-6 days')
        ORDER BY min(started_at)`);
      expect(weeks).toHaveLength(expected.length);
      weeks.forEach(([value], index) =>
        expect(value).toBeCloseTo(expected[index]![0]!, 6),
      );
    }
  });

  it("averages the last seven days along the views they had", async () => {
    const points = await shown("moving-average", {
      source: SOURCES.site,
      metric: "traffic.views",
    });
    const views = points.map(([value]) => Number(value));
    expect(views.reduce((a, b) => a + b, 0)).toBe(
      facts(
        `SELECT count(*) AS n FROM ${VISITS} WHERE site_id='site-a'`,
      )[0]![0],
    );
    points.forEach(([, average], index) => {
      const frame = views.slice(Math.max(0, index - 6), index + 1);
      expect(average).toBeCloseTo(
        frame.reduce((a, b) => a + b, 0) / frame.length,
        9,
      );
    });
  });
});

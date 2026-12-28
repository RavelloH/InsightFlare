import { describe, expect, it } from "vitest";

import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  ANALYSIS_PRESET_LIMITS,
  ANALYSIS_PRESETS,
  type AnalysisPresetResult,
  generateAnalysisFromEvents,
  instantiateAnalysisPreset,
  sampleAnalysisPreset,
} from "@/lib/custom-dashboards/presets/analyses";
import { sampleCardData } from "@/lib/custom-dashboards/presets/sample";

import { openPresetDatabase, readPresetCard, REPORT } from "./real-data";

const siteId = "site-a";
const signup = "custom:signup";
const opened = "custom:open";

function insertFieldFixture(
  definition: "search" | "generated",
  payloads: readonly Record<string, unknown>[],
) {
  const { db, env } = openPresetDatabase();
  const when = REPORT.to - 1_000;
  const eventName = definition === "search" ? -115 : 12;
  if (definition === "search") {
    db.exec(
      "INSERT OR IGNORE INTO event_names(id, name) VALUES (-115, '#site_search')",
    );
  }
  const insert = db.prepare(`INSERT INTO events(
    site_pk, event_name_id, event_id, occurred_at, received_at, source,
    properties_json, node_count, payload_bytes
  ) VALUES (1, ?, ?, ?, ?, 'browser', ?, ?, ?)`);
  for (const [index, properties] of payloads.entries()) {
    const json = JSON.stringify(properties);
    insert.run(
      eventName,
      `generated-${index}`,
      when,
      when,
      json,
      Object.keys(properties).length + 1,
      json.length,
    );
  }
  return { db, env, eventName };
}

function config(result: AnalysisPresetResult): DashboardConfigV2 {
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}

const field = (path: string, valueType: string, events = 30) => ({
  path,
  valueType,
  events,
});

describe("analysis presets", () => {
  it.each(ANALYSIS_PRESETS.map(({ id }) => id))(
    "%s builds an isolated config and passes through the shared sample datasets",
    (id) => {
      const analysis = config(sampleAnalysisPreset(id));
      expect(analysis.cards.length).toBeGreaterThan(1);
      expect(analysis.layout.items.map(({ cardId }) => cardId)).toEqual(
        analysis.cards.map(({ id }) => id),
      );
      expect(new Set(analysis.cards.map(({ id }) => id)).size).toBe(
        analysis.cards.length,
      );
      for (const card of analysis.cards) {
        for (const query of card.queries)
          expect(query.source).toEqual({ type: "site", siteId: "example.com" });
        const sample = sampleCardData(card);
        expect(sample.issues).toEqual([]);
        expect(sample.datasets.length).toBeGreaterThan(0);
        expect(
          sample.datasets.every(
            ({ metadata }) => metadata.provenance === "mock",
          ),
        ).toBe(true);
      }
    },
  );

  it("requires valid selectors and explicit mappings and preserves exact tagged identities", () => {
    const build = (eventKeys: string[]) =>
      instantiateAnalysisPreset("event-comparison", { siteId, eventKeys });
    expect(build([signup])).toMatchObject({
      ok: false,
      issues: [{ code: "invalid_event_targets" }],
    });
    expect(build([signup, signup])).toMatchObject({
      ok: false,
      issues: [{ code: "invalid_event_targets" }],
    });
    expect(build([signup, "system:unknown"])).toMatchObject({
      ok: false,
      issues: [{ code: "invalid_event_targets" }],
    });
    const byIdentity = config(build(["system:@purchase", "custom:@purchase"]));
    for (const card of byIdentity.cards)
      for (const query of card.queries) {
        expect(query).toMatchObject({
          kind: "explore",
          definition: {
            eventTargets: ["custom:@purchase", "system:@purchase"],
          },
        });
      }
    expect(
      instantiateAnalysisPreset("ai-usage", { siteId, eventKeys: [signup] }),
    ).toMatchObject({
      ok: false,
      issues: [{ code: "required", param: "model" }],
    });
    for (const property of [
      "/customerId",
      "/products/*/price",
      "/a~2",
      "/a//b",
      "/\u0000x",
    ])
      expect(
        instantiateAnalysisPreset("numeric-property", {
          siteId,
          eventKeys: [signup],
          values: { property },
        }),
      ).toMatchObject({
        ok: false,
        issues: [{ code: "invalid_value", param: "property" }],
      });
    expect(
      generateAnalysisFromEvents({
        siteId: "public:share",
        eventKeys: [signup],
      }),
    ).toMatchObject({ ok: false, issues: [{ code: "invalid_site" }] });
  });
});

describe("deterministic event analysis", () => {
  it("selects typed scalar fields, excludes private and mixed fields, and keeps stable ordering", () => {
    const inputs = [
      field("/accountId", "number", 100),
      field("/accountId", "null"),
      field("/metadata/plan", "string", 80),
      field("/metadata/plan", "number", 20),
      field("/metadata/score", "number", 90),
      field("/email", "string", 60),
      field("/items/*/name", "string", 90),
      field("/enabled", "boolean", 75),
      { ...field("/tokenizedLabel", "string", 50), distinctValues: 200 },
      field("/empty", "null", 70),
    ];
    const first = generateAnalysisFromEvents({
      siteId,
      eventKeys: [signup],
      fieldsByEvent: { [signup]: inputs },
    });
    expect(
      generateAnalysisFromEvents({
        siteId,
        eventKeys: [signup],
        fieldsByEvent: { [signup]: [...inputs].reverse() },
      }),
    ).toEqual(first);
    expect(first).toMatchObject({
      ok: true,
      omittedFields: [
        { path: "/email", reason: "privacy" },
        { path: "/items/*/name", reason: "invalid_path" },
        { path: "/metadata/plan", reason: "mixed_type" },
      ],
    });
    const analysis = config(first);
    expect(analysis.cards.map(({ title }) => title)).toEqual(
      expect.arrayContaining([
        "accountId · Distinct values",
        "metadata / score · Numeric statistics",
        "metadata / score · Distribution",
        "enabled · True among boolean values",
        "tokenizedLabel · Distinct values",
      ]),
    );
    expect(JSON.stringify(analysis)).not.toContain('"operation":"sum"');
    expect(JSON.stringify(analysis)).not.toContain('"path":"/empty"');
  });

  it("uses approved system field metadata and separates conflicting types across event identities", () => {
    const system = "system:#site_search";
    const result = generateAnalysisFromEvents({
      siteId,
      eventKeys: [signup, system],
      fieldsByEvent: {
        [system]: [
          field("/resultCount", "number"),
          field("/query", "string"),
          field("/method", "string"),
        ],
        [signup]: [field("/resultCount", "string")],
      },
    });
    const analysis = config(result);
    expect(result).toMatchObject({
      omittedFields: [{ eventKey: system, path: "/query", reason: "privacy" }],
    });
    for (const matching of analysis.cards.filter(({ title }) =>
      title.includes("resultCount"),
    )) {
      const key = matching.title?.startsWith(system) ? system : signup;
      expect(matching.queries[0]).toMatchObject({
        definition: { eventTargets: [key] },
      });
    }
    expect(
      analysis.cards.filter(({ title }) => title.includes("resultCount")),
    ).toHaveLength(3);
  });

  it("builds without a catalog and caps suggested fields and cards", () => {
    const fallback = config(
      generateAnalysisFromEvents({ siteId, eventKeys: [signup] }),
    );
    const fields = Array.from({ length: 50 }, (_, i) =>
      field(`/metric${i}`, "number", 100 - i),
    );
    const result = generateAnalysisFromEvents({
      siteId,
      eventKeys: [signup],
      fieldsByEvent: { [signup]: fields },
    });
    expect(fallback.cards).toHaveLength(6);
    expect(config(result).cards).toHaveLength(ANALYSIS_PRESET_LIMITS.cards);
    expect(
      result.ok &&
        result.omittedFields.filter(({ reason }) => reason === "budget"),
    ).toHaveLength(ANALYSIS_PRESET_LIMITS.fieldsPerEvent - 3);
  });
});

const presetValues = {
  "numeric-property": { property: "/property" },
  "api-usage": { endpoint: "/plan" },
  "ai-usage": { model: "/plan" },
  "feature-adoption": { feature: "/plan" },
  "content-engagement": { content: "/plan" },
  "business-conversion": { goal: "goal-1", funnel: "funnel-1" },
  "site-search": { resultCount: "/property" },
} as const;

describe("analysis preset SQL fixtures", () => {
  it.each(
    ANALYSIS_PRESETS.map((preset) => [preset.id, preset.events.min] as const),
  )(
    "%s executes the shared Canvas providers against SQLite",
    async (id, eventCount) => {
      const { db, env } = openPresetDatabase();
      try {
        const eventKeys = [signup, opened].slice(0, eventCount);
        const values = presetValues[id as keyof typeof presetValues];
        const analysis = config(
          instantiateAnalysisPreset(id, { siteId, eventKeys, values }),
        );
        const reads = new Map();
        for (const [index, card] of analysis.cards.entries()) {
          const read = await readPresetCard(
            env,
            card,
            analysis.layout.items[index]!.size,
          );
          expect(
            read.status,
            card.id +
              ": " +
              JSON.stringify(
                read.queries.map(({ status, queryId }) => ({
                  status,
                  queryId,
                })),
              ),
          ).toBe("ok");
          expect(read.transformIssues).toEqual([]);
          reads.set(card.id, read);
        }
        if (eventCount > 0) {
          const expected = db
            .prepare(
              `SELECT COUNT(*) AS n FROM events
            WHERE site_pk = 1 AND event_name_id = 11 AND occurred_at >= ? AND occurred_at < ?`,
            )
            .get(REPORT.from, REPORT.to)?.n;
          expect(
            reads.get("activity-1")?.datasets[0].rows[0].values.events,
          ).toEqual({ kind: "value", value: expected });
        } else {
          expect(reads.get("goal-rate-1")?.datasets.length).toBeGreaterThan(0);
          expect(
            reads.get("conversion-funnel-2")?.datasets.length,
          ).toBeGreaterThan(0);
        }
      } finally {
        db.close();
      }
    },
  );

  it("keeps missing, null and changed-type records out of the boolean denominator", async () => {
    const { db, env, eventName } = insertFieldFixture("generated", [
      { enabled: true, stats: { value: 8 } },
      { enabled: false, stats: { value: null } },
      { enabled: true, stats: { value: 0 } },
      { enabled: null, stats: { value: "8" } },
      { enabled: 1 },
      {},
    ]);
    try {
      const analyzed = config(
        generateAnalysisFromEvents({
          siteId,
          eventKeys: [opened],
          fieldsByEvent: {
            [opened]: [
              field("/enabled", "boolean"),
              field("/stats/value", "number"),
            ],
          },
        }),
      );
      const rate = analyzed.cards.find(({ id }) =>
        id.startsWith("boolean-rate"),
      )!;
      const statistics = analyzed.cards.find(({ id }) =>
        id.startsWith("numeric-summary"),
      )!;
      const histogram = analyzed.cards.find(({ id }) =>
        id.startsWith("numeric-distribution"),
      )!;
      const outcome = await readPresetCard(env, rate, "cube");
      const drift = await readPresetCard(env, statistics, "fat");
      expect(drift).toMatchObject({
        status: "unavailable",
        queries: [
          {
            status: "error",
            code: "invalid-input",
            path: "statistics",
          },
        ],
      });
      db.prepare(
        `UPDATE events SET properties_json = json_remove(properties_json, '$.stats.value')
        WHERE site_pk = 1 AND event_name_id = ? AND json_type(properties_json, '$.stats.value') = 'text'`,
      ).run(eventName);
      const numeric = await readPresetCard(env, statistics, "fat");
      const bins = await readPresetCard(env, histogram, "fat");
      expect(
        [outcome.status, numeric.status, bins.status],
        JSON.stringify([numeric.queries, bins.queries]),
      ).toEqual(["ok", "ok", "ok"]);
      const expected = db
        .prepare(
          `SELECT
        1.0 * SUM(json_type(properties_json, '$.enabled') = 'true')
          / SUM(json_type(properties_json, '$.enabled') IN ('true','false')) AS rate,
        COUNT(CASE WHEN json_type(properties_json, '$.stats.value') IN ('integer','real') THEN 1 END) AS present,
        AVG(CASE WHEN json_type(properties_json, '$.stats.value') IN ('integer','real')
          THEN json_extract(properties_json, '$.stats.value') END) AS average
        FROM events WHERE site_pk = 1 AND event_name_id = ?`,
        )
        .get(eventName)!;
      expect(
        outcome.datasets.find(({ id }) => id === "share")?.rows[0]?.values
          .value,
      ).toEqual({ kind: "value", value: expected.rate });
      expect(numeric.datasets[0]?.rows[0]?.values).toMatchObject({
        present: { kind: "value", value: expected.present },
        average: { kind: "value", value: Number(expected.average).toFixed(1) },
      });
      const total = bins.datasets[0]?.rows.reduce((sum, row) => {
        const frequency = row.values.range_frequency;
        return (
          sum + (frequency?.kind === "value" ? Number(frequency.value) : 0)
        );
      }, 0);
      expect(total).toBe(expected.present);
    } finally {
      db.close();
    }
  });

  it("counts reported zero results, and preserves an unknown rate with no reports", async () => {
    const { db, env } = insertFieldFixture("search", [
      { method: "app", resultCount: 0 },
      { method: "url", resultCount: 1 },
      { method: "form" },
      { method: "input", resultCount: null },
    ]);
    try {
      const result = config(
        instantiateAnalysisPreset("site-search", {
          siteId,
          eventKeys: ["system:#site_search"],
          values: { resultCount: "/resultCount" },
        }),
      );
      const card = result.cards.find(({ id }) =>
        id.startsWith("empty-result-rate"),
      )!;
      const read = async () => {
        const outcome = await readPresetCard(env, card, "cube");
        expect(outcome.status).toBe("ok");
        return outcome.datasets.find(({ id }) => id === "share")?.rows[0]
          ?.values.value;
      };
      expect(await read()).toEqual({ kind: "value", value: 0.5 });
      db.exec(
        `UPDATE events SET properties_json = '{"method":"url"}' WHERE event_name_id = -115`,
      );
      expect(await read()).toEqual({ kind: "null" });
    } finally {
      db.close();
    }
  });
});

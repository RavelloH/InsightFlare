import type { DatabaseSync } from "node:sqlite";

import {
  cleanSystemEvent,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  instantiateOfficialAnalysis,
  OFFICIAL_ANALYSES,
  type OfficialAnalysisId,
} from "@/lib/custom-dashboards/presets/official-analyses";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { Env } from "@/lib/edge/types";

import { type OfficialAnswer, officialAnswers } from "./official-answers";
import {
  NOW,
  openPresetDatabase,
  readProjectPresetCard,
  REPORT,
} from "./real-data";

const siteId = "site-a";
const label = (id: string) => id;
const recent = NOW - 60_000;

function fixture(db: DatabaseSync) {
  let id = 0;
  const raw = (
    eventNameId: number,
    properties: Record<string, unknown>,
    options: {
      readonly foreign?: boolean;
      readonly time?: number;
      readonly visit?: string;
    } = {},
  ) => {
    const propertiesJson = JSON.stringify(properties);
    const time = options.time ?? recent - id * 100;
    db.prepare(
      `INSERT INTO events(event_id,site_pk,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes)
       VALUES(?,?,?,?,?,'browser',?,?,?,?)`,
    ).run(
      "official-" + id++,
      options.foreign ? 2 : 1,
      eventNameId,
      time,
      time,
      options.visit ?? null,
      propertiesJson,
      Object.keys(properties).length + 1,
      propertiesJson.length,
    );
  };
  const browser = (
    name: string,
    properties: Record<string, unknown>,
    options?: Parameters<typeof raw>[2],
  ) => {
    const definition = systemEventRegistry.get(name);
    const clean = definition && cleanSystemEvent(definition, properties);
    if (!definition || !clean)
      throw new Error("Invalid system fixture: " + name);
    raw(definition.id, clean, options);
  };
  const visit = { visit: "site-a-0-0-0" };

  browser(
    "#outbound_click",
    {
      url: "https://docs.example/guide",
      domain: "docs.example",
      text: "Guide",
    },
    visit,
  );
  browser("#internal_click", { path: "/pricing", target: "same_tab" }, visit);
  browser(
    "#file_download",
    {
      name: "guide",
      host: "docs.example",
      path: "/guide.pdf",
      extension: "pdf",
    },
    visit,
  );
  browser("#contact_click", { channel: "email", name: "sales" }, visit);
  browser("#share", { channel: "native", action: "intent" }, visit);
  browser("#share", { channel: "native", action: "completed" }, visit);
  browser("#anchor_navigation", { anchor: "install" }, visit);
  // A renamed historical tracker record may still have the original raw URL.
  raw(-100, {
    url: "https://docs.example/guide?access_token=legacy-secret",
    domain: "docs.example",
  });
  db.exec(`INSERT INTO event_names(id,site_pk,name) VALUES
    (21,1,'#outbound_click'),(22,1,'purchase'),(23,1,'refund'),(24,1,'view_item')`);
  raw(21, { url: "https://ordinary.example/", domain: "ordinary.example" });
  browser(
    "#outbound_click",
    { url: "https://foreign.example/", domain: "foreign.example" },
    { foreign: true },
  );

  browser(
    "#site_search",
    { method: "url", query: "pricing", resultCount: 2 },
    visit,
  );
  browser(
    "#site_search",
    { method: "app", query: "undocumented", resultCount: 0 },
    visit,
  );
  browser("#site_search", { method: "form", query: "private@example.test" });
  browser("#site_search", { method: "input" });
  raw(-115, { method: "app", resultCount: "0" });
  browser(
    "#site_search",
    { method: "url", query: "older", resultCount: 1 },
    { time: REPORT.from - 1_000 },
  );
  browser(
    "#site_search",
    { method: "app", query: "foreign", resultCount: 0 },
    { foreign: true },
  );

  browser("#element_click", { name: "signup", type: "button" }, visit);
  browser("#element_click", { name: "signup", type: "button" }, visit);
  browser("#element_impression", { name: "signup", visibleRatio: 75 }, visit);

  browser("#form_start", { form: "signin", hesitationMs: 1_000 }, visit);
  browser(
    "#form_submit",
    { form: "signin", outcome: "attempt", durationMs: 2_000 },
    visit,
  );
  browser(
    "#form_submit",
    { form: "signin", outcome: "success", durationMs: 4_000 },
    visit,
  );
  browser(
    "#form_submit",
    { form: "signin", outcome: "abandon", lastField: "company" },
    visit,
  );
  browser(
    "#form_submit",
    { form: "signin", outcome: "failure", reason: "server" },
    visit,
  );
  browser(
    "#form_field",
    {
      form: "signin",
      field: "company",
      type: "text",
      changed: true,
      focusMs: 2_000,
      hesitationMs: 1_500,
      refocusCount: 1,
    },
    visit,
  );
  browser(
    "#file_select",
    {
      form: "profile",
      field: "avatar",
      category: "image",
      count: 2,
      size: "under_100kb",
    },
    visit,
  );

  browser(
    "#media_start",
    {
      provider: "html5",
      type: "video",
      name: "intro",
      src: "/intro.mp4?key=private-token",
    },
    visit,
  );
  browser(
    "#media_start",
    { provider: "vimeo", type: "video", videoId: "123456" },
    visit,
  );
  browser(
    "#media_end",
    {
      provider: "html5",
      type: "video",
      completed: true,
      playedMs: 8_000,
      watchedPercent: 75,
    },
    visit,
  );
  browser(
    "#media_end",
    { provider: "vimeo", type: "video", completed: false, playedMs: 2_000 },
    visit,
  );
  raw(-113, { provider: "html5", type: "video", playedMs: 5_000 });
  raw(-111, {
    provider: "html5",
    type: "video",
    completed: true,
    playedMs: 500,
  });
  raw(-112, { provider: "html5", type: "video", watchedPercent: 55 });
  browser(
    "#media_error",
    { provider: "youtube", type: "video", error: "network" },
    visit,
  );

  browser("#copy", { type: "code", length: 12, name: "example" }, visit);
  browser("#print", {}, visit);
  browser(
    "#engagement",
    {
      activeMs: 5_000,
      visibleMs: 10_000,
      idleMs: 5_000,
      endReason: "leave",
      method: "activity_timeout",
    },
    visit,
  );
  browser("#ui_interaction", { type: "accordion", action: "open" }, visit);

  browser("#404", { detection: "marker", requestedPath: "/old" }, visit);
  browser("#network_change", { offlineMs: 5_000, effectiveType: "4g" }, visit);
  browser("#pwa_install_prompt", { outcome: "shown", source: "app" }, visit);
  browser("#pwa_install", { source: "browser_event" }, visit);
  browser(
    "#pwa_launch",
    { displayMode: "standalone", detection: "media_query" },
    visit,
  );

  browser(
    "#webmcp_call",
    {
      toolKey: "docs",
      outcome: "success",
      invocation: "webmcp",
      durationMs: 5,
    },
    visit,
  );
  browser(
    "#webmcp_call",
    {
      toolKey: "docs",
      outcome: "failure",
      invocation: "app_adapter",
      durationMs: 105,
      errorCode: "execution",
    },
    visit,
  );
  browser(
    "#webmcp_call",
    { toolKey: "help", outcome: "cancelled", invocation: "webmcp" },
    visit,
  );
  browser("#webmcp_call", {
    toolKey: "help",
    outcome: "unknown",
    invocation: "webmcp",
  });

  raw(22, { currency: "USD", value: 190 });
  raw(23, { currency: "USD", value: 90 });
  raw(24, { itemCount: 1 });
  raw(-1, { currency: "USD", amountMinor: 15_000, orderId: "test" });
  raw(-2, {
    currency: "USD",
    amountMinor: 3_000,
    orderId: "test",
    refundId: "test",
  });
}

function scalar(result: CanvasCardRead, card: DashboardCardV2) {
  const definition = card.visualization;
  if (definition.mode !== "preset") throw new Error("Expected preset metric");
  const value = definition.bindings.value?.[0];
  if (!value) throw new Error("Expected a metric value");
  const dataset = result.datasets.find(({ id }) => id === value.datasetId);
  const cell = dataset?.rows[0]?.values[value.fieldId];
  return cell?.kind === "value" ? Number(cell.value) : null;
}

function fixtureCard(config: DashboardConfigV2, title: string) {
  const card = config.cards.find((candidate) => candidate.title === title);
  if (!card) throw new Error("Missing fixture card: " + title);
  return card;
}

function runCard(env: Env, id: OfficialAnalysisId, title: string) {
  const config = instantiateOfficialAnalysis({ id, siteId, label });
  const card = fixtureCard(config, title);
  return readProjectPresetCard(env, config, card).then((result) => ({
    result,
    card,
  }));
}

function verifyAnswer(
  result: CanvasCardRead,
  card: DashboardCardV2,
  answer: OfficialAnswer,
) {
  expect(result).toMatchObject({ status: "ok", transformIssues: [] });
  if (typeof answer === "number") {
    expect(scalar(result, card)).toBeCloseTo(answer, 8);
    return;
  }
  if (answer.kind === "share") {
    for (const [id, expected] of [
      ["matching", answer.matching],
      ["eligible", answer.eligible],
    ] as const) {
      expect(
        result.datasets.find((dataset) => dataset.id === id)?.rows,
      ).toEqual([
        { key: [], values: { value: { kind: "value", value: expected } } },
      ]);
    }
    expect(scalar(result, card)).toBe(answer.matching / answer.eligible);
    return;
  }
  if (answer.kind === "figures") {
    for (const [id, expected] of Object.entries(answer.values)) {
      const cell = result.datasets.find((dataset) => dataset.id === id)?.rows[0]
        ?.values.value;
      expect(
        cell?.kind === "value" ? Number(cell.value) : null,
        id,
      ).toBeCloseTo(expected, 8);
    }
    return;
  }
  const dataset = result.datasets[0];
  if (!dataset) throw new Error("Missing Canvas dataset");
  if (answer.kind === "binned") {
    const total = dataset.rows.reduce((sum, { values }) => {
      const cell = values.spread_frequency;
      return sum + (cell?.kind === "value" ? Number(cell.value) : 0);
    }, 0);
    expect(total).toBe(answer.total);
    return;
  }
  if (answer.kind === "table") {
    expect(dataset.columns.map(({ id }) => id)).toEqual(answer.fields);
    const rows = dataset.rows.map(({ values }) =>
      answer.fields.map((field) => {
        const cell = values[field];
        if (!cell) throw new Error("Missing dataset field " + field);
        const column = dataset.columns.find(({ id }) => id === field);
        if (cell.kind !== "value") return null;
        // SQL decimal values are encoded as strings on the wire.
        return column?.role === "measure" ? Number(cell.value) : cell.value;
      }),
    );
    expect(rows).toHaveLength(answer.rows.length);
    expect(rows).toEqual(expect.arrayContaining([...answer.rows]));
    return;
  }
  const day = Date.parse("2026-12-16T00:00:00Z");
  const positive = dataset.rows.filter(({ values }) => {
    expect(values.value?.kind).toBe("value");
    const count =
      values.value?.kind === "value" ? Number(values.value.value) : NaN;
    expect(count).toBeGreaterThanOrEqual(0);
    return count > 0;
  });
  const counts = {} as Record<string, number>;
  for (const { values } of positive) {
    expect(values.time).toEqual({ kind: "value", value: day });
    const series = values.series ?? values.unit;
    const key = series?.kind === "value" ? String(series.value) : "total";
    expect(counts).not.toHaveProperty(key);
    if (values.value?.kind === "value")
      counts[key] = Number(values.value.value);
  }
  expect(counts).toEqual(answer.counts);
}

describe("official analysis SQLite fixture", () => {
  it.each(OFFICIAL_ANALYSES)(
    "$id matches the independent answer for each card on the migrated schema",
    async ({ id, version }) => {
      const { db, env } = openPresetDatabase({ migrate: true });
      try {
        fixture(db);
        const config = instantiateOfficialAnalysis({ id, siteId, label });
        const answers: Readonly<Record<string, OfficialAnswer>> =
          officialAnswers[id];
        expect(version).toBe(1);
        expect(config.cards.map(({ title }) => title).sort()).toEqual(
          Object.keys(answers).sort(),
        );
        for (const [name, answer] of Object.entries(answers)) {
          const card = fixtureCard(config, name);
          try {
            verifyAnswer(
              await readProjectPresetCard(env, config, card),
              card,
              answer,
            );
          } catch (cause) {
            throw new Error(id + "/" + name, { cause });
          }
        }
      } finally {
        db.close();
      }
    },
    20_000,
  );

  it("keeps historical, private and cross-site values out of published tables", async () => {
    const { db, env } = openPresetDatabase({ migrate: true });
    try {
      fixture(db);
      const domains = await runCard(env, "links", "outboundDomains");
      expect(JSON.stringify(domains.result)).not.toMatch(
        /legacy-secret|ordinary\.example|foreign\.example/,
      );
      const assets = await runCard(env, "media", "htmlMediaAssets");
      expect(JSON.stringify(assets.result)).not.toContain("private-token");
      expect(assets.result.datasets[0]?.rows[0]?.values.src).toEqual({
        kind: "value",
        value: "/intro.mp4",
      });
      const keywords = await runCard(env, "site-search", "searchKeywords");
      expect(JSON.stringify(keywords.result)).not.toMatch(
        /private@example\.test|foreign/,
      );
      expect(
        keywords.result.datasets[0]?.rows.map((row) => row.values.query),
      ).toEqual(
        expect.arrayContaining([
          { kind: "value", value: "pricing" },
          { kind: "value", value: "undocumented" },
        ]),
      );
    } finally {
      db.close();
    }
  }, 15_000);

  it("inherits the reporting window, page filter and reference from the Canvas host", async () => {
    const { db, env } = openPresetDatabase({ migrate: true });
    try {
      fixture(db);
      const config = instantiateOfficialAnalysis({
        id: "site-search",
        siteId,
        label,
      });
      const card = fixtureCard(config, "searches");
      const result = await readPrivateCanvasCardData(
        new Request("https://app.test/api/private/dashboards"),
        env,
        {
          session: {
            userId: "owner",
            username: "owner",
            displayName: "owner",
            systemRole: "user",
            exp: 9_999_999_999,
          },
          dashboardTeamId: null,
          project: {
            kind: "site",
            siteId,
            revision: "official:site-search:1:en",
          },
          config: {
            ...config,
            defaults: { ...config.defaults, filterDsl: 'page.path eq "/"' },
          },
          card,
          timeRange: {
            kind: "absolute",
            from: new Date(REPORT.from).toISOString(),
            to: new Date(REPORT.to).toISOString(),
            timeZone: "Asia/Hong_Kong",
          },
          reference: { mode: "previous" },
          nowMs: NOW,
        },
      );
      expect(result.status).toBe("ok");
      expect(scalar(result, card)).toBe(2);
      expect(result.referenceDatasets[0]?.rows[0]?.values.value).toEqual({
        kind: "value",
        value: 0,
      });
      expect(result.datasets[0]?.metadata.window?.timeZone).toBe(
        "Asia/Hong_Kong",
      );
      const otherProject = instantiateOfficialAnalysis({
        id: "site-search",
        siteId: "site-b",
        label,
      });
      expect(
        await readProjectPresetCard(
          env,
          otherProject,
          fixtureCard(otherProject, "searches"),
        ),
      ).toMatchObject({
        status: "unavailable",
        datasets: [],
        queries: [
          { status: "error", code: "capability-denied" },
          { status: "error", code: "capability-denied" },
        ],
      });
    } finally {
      db.close();
    }
  });

  it("distinguishes empty reporting windows, an unknown ratio and a partial ranked table", async () => {
    const { db, env } = openPresetDatabase({ migrate: true });
    try {
      fixture(db);
      const beforeHistory = REPORT.from - 60 * 86_400_000;
      const report = { from: beforeHistory, to: beforeHistory + 60_000 };
      const empty = instantiateOfficialAnalysis({
        id: "site-search",
        siteId,
        label,
      });
      const searches = fixtureCard(empty, "searches");
      const share = fixtureCard(empty, "noResultShare");
      const keywords = fixtureCard(empty, "searchKeywords");
      expect(
        scalar(
          await readProjectPresetCard(env, empty, searches, report),
          searches,
        ),
      ).toBe(0);
      expect(
        scalar(await readProjectPresetCard(env, empty, share, report), share),
      ).toBeNull();
      expect(
        (await readProjectPresetCard(env, empty, keywords, report)).datasets[0]
          ?.rows,
      ).toEqual([]);

      const definition = systemEventRegistry.get("#element_click");
      if (!definition) throw new Error("Missing element click observation");
      db.prepare(
        `WITH RECURSIVE samples(n) AS (
          VALUES (1) UNION ALL SELECT n + 1 FROM samples WHERE n < 905
        ), payloads AS (
          SELECT n, json_object('name', printf('element-%03d', n), 'type', 'button') AS payload FROM samples
        )
        INSERT INTO events(event_id, site_pk, event_name_id, occurred_at, received_at,
          source, visit_id, properties_json, node_count, payload_bytes)
        SELECT 'many-elements-' || n, 1, ?, ?, ?, 'browser', 'site-a-0-0-0',
          payload, 3, length(payload) FROM payloads`,
      ).run(definition.id, recent, recent);
      const { result } = await runCard(env, "elements", "clickedElements");
      const dataset = result.datasets[0];
      expect(
        result.status,
        JSON.stringify({
          rows: dataset?.rows.length,
          metadata: dataset?.metadata,
        }),
      ).toBe("partial");
      expect(dataset?.metadata).toMatchObject({
        completeness: "partial",
        truncated: true,
      });
      expect(dataset?.rows.length).toBeGreaterThanOrEqual(100);
      expect(dataset?.rows.length).toBeLessThan(906);
      const [top, ...remaining] = dataset!.rows;
      expect(top?.values).toMatchObject({
        name: { value: "signup" },
        value: { value: 2 },
      });
      const names = new Set<string>();
      for (const { values } of remaining) {
        expect(values.value).toEqual({ kind: "value", value: 1 });
        const name = values.name;
        if (name?.kind !== "value") throw new Error("Missing element name");
        expect(String(name.value)).toMatch(/^element-\d{3}$/);
        const sample = Number(String(name.value).slice("element-".length));
        expect(sample).toBeGreaterThanOrEqual(1);
        expect(sample).toBeLessThanOrEqual(905);
        names.add(String(name.value));
      }
      expect(names.size).toBe(remaining.length);
    } finally {
      db.close();
    }
  });
});

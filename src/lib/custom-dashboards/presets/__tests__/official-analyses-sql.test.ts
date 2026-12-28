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

import { NOW, openPresetDatabase, readPresetCard, REPORT } from "./real-data";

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
    { url: "https://docs.example/guide", domain: "docs.example" },
    visit,
  );
  browser("#internal_click", { path: "/pricing", target: "same_tab" }, visit);
  browser(
    "#file_download",
    { host: "docs.example", path: "/guide.pdf", extension: "pdf" },
    visit,
  );
  browser("#contact_click", { channel: "email" }, visit);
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
    "#form_field",
    {
      form: "signin",
      field: "company",
      type: "text",
      changed: true,
      focusMs: 2_000,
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

function layoutCard(config: DashboardConfigV2, title: string) {
  const card = config.cards.find((candidate) => candidate.title === title);
  const item =
    card && config.layout.items.find(({ cardId }) => cardId === card.id);
  if (!card || !item) throw new Error("Missing fixture card: " + title);
  return { card, size: item.size };
}

function runCard(env: Env, id: OfficialAnalysisId, title: string) {
  const config = instantiateOfficialAnalysis({ id, siteId, label });
  const { card, size } = layoutCard(config, title);
  return readPresetCard(env, card, size).then((result) => ({ result, card }));
}

describe("official analysis SQLite fixture", () => {
  it("executes each registered card with the shared private provider and comparison", async () => {
    const { db, env } = openPresetDatabase();
    try {
      fixture(db);
      for (const { id } of OFFICIAL_ANALYSES) {
        const config = instantiateOfficialAnalysis({ id, siteId, label });
        for (const { title } of config.cards) {
          const { card, size } = layoutCard(config, title);
          const result = await readPresetCard(env, card, size);
          expect(result, id + "/" + title).toMatchObject({
            status: "ok",
            transformIssues: [],
          });
        }
      }
    } finally {
      db.close();
    }
  }, 20_000);

  it("keeps site scope, stable event identities and reported-result denominators", async () => {
    const { db, env } = openPresetDatabase();
    try {
      fixture(db);
      for (const [id, name, expected] of [
        ["links", "outboundClicks", 2],
        ["links", "downloadIntents", 1],
        ["links", "outboundVisitors", 1],
        ["links", "outboundSessions", 1],
        ["site-search", "searches", 5],
        ["site-search", "knownSearchResults", 2],
        ["site-search", "searchesWithResults", 1],
        ["site-search", "searchesWithoutResults", 1],
        ["site-search", "noResultShare", 0.5],
        ["site-search", "keywordCoverage", 0.4],
        ["elements", "elementClicks", 2],
        ["elements", "elementImpressions", 1],
        ["forms", "submitAttempts", 1],
        ["forms", "averageFormTime", 3_000],
        ["media", "playbackCompletions", 1],
        ["media", "completionShare", 0.5],
        ["media", "playbackSummaries", 3],
        ["content-interactions", "printDialogs", 1],
        ["content-interactions", "activeTime", 5_000],
        ["page-diagnostics", "networkReconnects", 1],
        ["webmcp", "webmcpCalls", 4],
        ["webmcp", "webmcpFailureShare", 0.5],
        ["webmcp", "webmcpP95", 100],
        ["commerce", "purchaseObservations", 1],
        ["commerce", "refundObservations", 1],
      ] as const) {
        const { result, card } = await runCard(env, id, name);
        expect(scalar(result, card), id + "/" + name).toBeCloseTo(expected);
      }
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
    const { db, env } = openPresetDatabase();
    try {
      fixture(db);
      const config = instantiateOfficialAnalysis({
        id: "site-search",
        siteId,
        label,
      });
      const { card } = layoutCard(config, "searches");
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
    } finally {
      db.close();
    }
  });
});

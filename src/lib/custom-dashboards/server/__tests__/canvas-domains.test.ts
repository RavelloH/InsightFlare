// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import type { DatasetValue, TypedDataset } from "@/lib/analytics/dataset";
import { handlePlannedSiteAttributionReport } from "@/lib/api-v1/analytics/attribution";
import { handlePlannedSiteRevenueSummary } from "@/lib/api-v1/analytics/revenue";
import { handlePlannedSiteSessionPaths } from "@/lib/api-v1/analytics/session-paths";
import {
  type DashboardCardV2,
  dashboardConfigV2Schema,
  normalizeDashboardConfig,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { canvasDomainReportSchema } from "@/lib/custom-dashboards/contract/domain-reports";
import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import { executeCanvasFixed } from "@/lib/custom-dashboards/server/canvas-fixed";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import {
  readPrincipalAnalysisCards,
  resolvePrincipalAnalysisProject,
} from "@/lib/custom-dashboards/server/custom-analysis-principal";
import { canvasConfigProblem } from "@/lib/custom-dashboards/server/dashboards";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { clearExchangeRates } from "@/lib/edge/events/exchange-rates";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const TO = FROM + 2 * DAY;
const NOW = TO + DAY;
const LARGE = 6_000_000_000_000_001;
const timeRange = {
  kind: "absolute",
  from: new Date(FROM).toISOString(),
  to: new Date(TO).toISOString(),
  timeZone: "UTC",
} as const;
const source = { type: "site", siteId: "shop" } as const;
const context = {
  filterMode: "inherit",
  filterDsl: "",
  scopePreference: "auto",
} as const;
const principal: ApiKeyPrincipal = {
  keyId: "key",
  teamId: "team",
  prefix: "prefix",
  status: "active",
  siteIds: ["shop"],
  scopes: ["analytics:read", "analysis:read"],
};

let db: DatabaseSync;
let env: Env;

function visit(
  id: string,
  session: string,
  visitor: string,
  timestamp: number,
  path: string,
  {
    site = 1,
    country = "JP",
    channel = "",
  }: { site?: number; country?: string; channel?: string } = {},
) {
  db.prepare(
    `
    INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,
      status,pathname,hostname,country,utm_medium)
    VALUES(?,?,?,?,?,?,?,'finalized',?,'shop.test',?,?)`,
  ).run(
    site,
    site === 1 ? "shop" : "outside",
    id,
    session,
    visitor,
    timestamp,
    timestamp + 1000,
    path,
    country,
    channel,
  );
}

function event(
  id: string,
  name: number,
  timestamp: number,
  visitId: string | null,
  payload: object,
  site = 1,
) {
  const properties = JSON.stringify(payload);
  db.prepare(
    `
    INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,
      visit_id,properties_json,node_count,payload_bytes)
    VALUES(?,?,?,?,?,'server',?,?,4,?)`,
  ).run(
    site,
    id,
    name,
    timestamp,
    timestamp,
    visitId,
    properties,
    properties.length,
  );
}

function purchase(
  id: string,
  timestamp: number,
  visitId: string,
  amountMinor: number,
  currency = "USD",
  site = 1,
) {
  event(
    id,
    -1,
    timestamp,
    visitId,
    { orderId: id, amountMinor, currency },
    site,
  );
}

type DomainInput = z.input<typeof canvasDomainReportSchema>;
type DomainCard = {
  readonly card: DashboardCardV2;
  readonly config: ReturnType<typeof makeConfig>;
};
function makeConfig(card: DashboardCardV2, filterDsl = "", compare = false) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { filterDsl, comparison: { mode: compare ? "previous" : "off" } },
    layout: { baseColumns: 6, items: [{ cardId: card.id, size: "fat" }] },
    cards: [card],
  });
}
function analysis(
  id: string,
  domain: DomainInput,
  options: {
    readonly shape?: "scalar" | "time-series" | "category-series";
    readonly filter?: string;
    readonly compare?: boolean;
    readonly siteId?: string;
  } = {},
): DomainCard {
  const shape = options.shape ?? "scalar";
  const ref = (fieldId: string) => ({ datasetId: "value", fieldId });
  const chart =
    shape === "category-series"
      ? {
          presetId: "table",
          bindings: { dimensions: [ref("label")], measures: [ref("value")] },
        }
      : shape === "time-series"
        ? {
            presetId: "line",
            bindings: { time: [ref("time")], value: [ref("value")] },
          }
        : { presetId: "metric", bindings: { value: [ref("value")] } };
  const card = {
    id: "domain",
    title: "",
    description: "",
    transforms: [],
    queries: [
      {
        id: "value",
        kind: "fixed",
        definitionId: id,
        source: { ...source, siteId: options.siteId ?? source.siteId },
        context,
        shape,
        domain,
        semanticParams: {},
        sourceParams: {},
      },
    ],
    visualization: {
      mode: "preset",
      presetVersion: 1,
      overrides: [],
      options: {},
      ...chart,
    },
  } as DashboardCardV2;
  const config = makeConfig(card, options.filter, options.compare);
  return { card: config.cards[0]!, config };
}
function read({ card, config }: DomainCard) {
  return readPrivateCanvasCardData(new Request("https://local.test/"), env, {
    card,
    config,
    dashboardTeamId: "team",
    interval: "day",
    nowMs: NOW,
    timeRange,
    session: {
      userId: "u",
      username: "u",
      displayName: "U",
      systemRole: "user",
      exp: 9_999_999_999,
    },
  });
}
const unwrap = (cell?: DatasetValue) =>
  cell?.kind === "value" ? cell.value : null;
const values = (data?: TypedDataset) =>
  data?.rows.map((row) => unwrap(row.values.value));

function queryRequest(body: object) {
  return new Request("https://local.test/site-query", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timeRange, ...body }),
  });
}
async function api(
  handle:
    | typeof handlePlannedSiteRevenueSummary
    | typeof handlePlannedSiteAttributionReport
    | typeof handlePlannedSiteSessionPaths,
  body: object,
) {
  const runtime = createEdgeSiteAnalyticsRuntime({
    env,
    siteId: source.siteId,
  });
  const response = await handle(
    queryRequest(body),
    principal,
    source.siteId,
    runtime,
    { paginationSecrets: env, capturedAtMs: NOW },
  );
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(200);
  return payload;
}
const mcp = (type: string, params: object, view?: string) =>
  toolsFor(
    env,
    {
      kind: "oauth",
      teamId: "team",
      siteIds: [source.siteId],
      scopes: ["analytics:read"],
      userId: "u",
      grantId: "grant",
    },
    new AbortController().signal,
    NOW,
  )("query", {
    subject: { type: "site", id: source.siteId },
    type,
    params,
    timeRange,
    ...(view ? { view } : {}),
  });

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES ('u','u@example.org','u','U'),('other','other@example.org','other','Other');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('team','Shop','shop','u'),('other','Other','other','other');
    INSERT INTO sites(id,team_id,name,domain,created_at) VALUES ('shop','team','Shop','shop.test',0),('outside','other','Other','outside.test',0);
    INSERT INTO site_identities(site_pk,site_id) VALUES (1,'shop'),(2,'outside');
    INSERT INTO event_names(id,site_pk,name) VALUES (9,1,'signup'),(10,1,'purchase');
  `);
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    MAIN_SECRET: "test-secret",
    SITE_SETTINGS_KV: { get: async () => null },
  } as unknown as Env;
  visit("before", "before", "u1", FROM - HOUR, "/", { channel: "email" });
  visit("a", "a", "u1", FROM + HOUR, "/");
  visit("a2", "a", "u1", FROM + HOUR + 1000, "/pricing");
  visit("a3", "a", "u1", FROM + HOUR + 2000, "/checkout");
  visit("a4", "a", "u1", FROM + HOUR + 3000, "/thanks");
  visit("b", "b", "u2", FROM + DAY + HOUR, "/", { channel: "email" });
  visit("b2", "b", "u2", FROM + DAY + HOUR + 1000, "/docs");
  visit("c", "c", "u3", FROM + DAY + HOUR, "/", { country: "US" });
  visit("c2", "c", "u3", FROM + DAY + HOUR + 1000, "/about", { country: "US" });
  visit("other", "other", "u4", FROM + 2 * HOUR, "/checkout", { site: 2 });
  purchase("before-order", FROM - HOUR + 1, "before", 50);
  purchase("first", FROM + HOUR + 10, "a", LARGE);
  purchase("second", FROM + DAY + HOUR + 10, "b", LARGE);
  purchase("yen", FROM + 3 * HOUR, "a", 200, "JPY");
  purchase("outside-order", FROM + 2 * HOUR + 1, "other", 100_000, "USD", 2);
  event("late-refund", -2, FROM + DAY + HOUR, null, {
    refundId: "r",
    orderId: "first",
    amountMinor: 1,
    currency: "USD",
  });
  event("signup-a", 9, FROM + HOUR + 2000, "a2", { plan: "pro" });
  event("signup-a-repeat", 9, FROM + HOUR + 3000, "a2", { plan: "pro" });
  event("signup-c", 9, FROM + DAY + HOUR + 2000, "c2", { plan: "free" });
  event("ordinary-purchase", 10, FROM + HOUR, "a", {
    orderId: "untrusted",
    amountMinor: 10_000,
    currency: "USD",
  });
  clearExchangeRates();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearExchangeRates();
  db.close();
});

describe("canonical domain cards", () => {
  it("keeps exact minor units and reconciles Canvas, REST and MCP before and after late refunds", async () => {
    const domain = { kind: "revenue", currency: "USD" } as const;
    const result = await read(
      analysis("revenue.net", domain, { compare: true }),
    );
    const net = (BigInt(LARGE) * 2n - 1n).toString();
    expect(values(result.datasets[0])).toEqual([net]);
    expect(values(result.referenceDatasets[0])).toEqual(["50"]);
    expect(result.datasets[0]?.columns[0]).toMatchObject({
      unit: "currency-minor:USD",
      type: "integer",
    });
    expect(result.queriesExecuted).toBe(2);
    const summary = await api(handlePlannedSiteRevenueSummary, {
      currency: "USD",
    });
    const agent = await mcp("revenue", { currency: "USD" });
    expect(summary).toMatchObject({
      data: {
        currencies: [
          {
            orders: 2,
            netMinor: net,
            averageOrderValueMinor: String(LARGE),
            exponent: 2,
          },
        ],
      },
    });
    expect(agent).toMatchObject({ data: summary.data });
    const trend = await read(
      analysis("revenue.net", domain, { shape: "time-series" }),
    );
    expect(values(trend.datasets[0])).toEqual([
      String(LARGE),
      String(LARGE - 1),
    ]);
    const yen = await read(
      analysis("revenue.net", { kind: "revenue", currency: "JPY" }),
    );
    expect(values(yen.datasets[0])).toEqual(["200"]);
    expect(yen.datasets[0]?.metadata.provider).toMatchObject({
      currency: "JPY",
      exponent: 0,
    });
  });

  it("retains exact partial conversion and identifies provisional or unavailable rates", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        schema: 1,
        base: "USD",
        currency: "JPY",
        rates: { "2026-08-11": 100 },
      }),
    );
    const report = analysis("revenue.net", {
      kind: "revenue",
      convertTo: "USD",
    });
    const result = await read(report);
    expect(values(result.datasets[0])).toEqual([
      (BigInt(LARGE) * 2n - 1n).toString(),
    ]);
    expect(result.datasets[0]?.metadata).toMatchObject({
      completeness: "partial",
      provider: { unconvertedCurrencies: ["JPY"] },
    });
    clearExchangeRates();
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const missing = await read(report);
    expect(missing.queries[0]).toMatchObject({
      status: "error",
      code: "revenue_rates_unavailable",
    });
    expect(missing.datasets).toEqual([]);
  });

  it("preserves fractional credit, counting, and independent conversion conditions", async () => {
    const conversion = {
      kind: "filter",
      expression: 'event.name eq "signup" AND event.payload("/plan") eq "pro"',
    } as const;
    const domain = {
      kind: "attribution",
      conversion,
      model: "linear",
      dimension: "channel",
      counting: "visitor",
    } as const;
    const result = await read(
      analysis("attribution.conversions", domain, { shape: "category-series" }),
    );
    expect(values(result.datasets[0])).toEqual([0.5, 0.5]);
    expect(result.datasets[0]?.metadata.provider).toMatchObject({
      model: "linear",
      counting: "visitor",
      lookbackDays: 30,
    });
    const { model, kind: _kind, ...request } = domain;
    const summary = await api(handlePlannedSiteAttributionReport, {
      ...request,
      models: [model],
    });
    expect(summary.data.groups[0]).toMatchObject({
      conversions: 1,
      attributed: 1,
    });
    const last = await read(
      analysis(
        "attribution.conversions",
        { ...domain, model: "last" },
        { shape: "category-series" },
      ),
    );
    expect(values(last.datasets[0])).toEqual([1]);
    const noFilter = { kind: "event", eventKey: "custom:signup" } as const;
    const agent = await mcp(
      "attribution",
      { ...request, conversion: noFilter, models: [model] },
      "report",
    );
    const eventSummary = await api(handlePlannedSiteAttributionReport, {
      ...request,
      conversion: noFilter,
      models: [model],
    });
    expect(agent).toMatchObject({ data: eventSummary.data });
    const eventTrend = await read(
      analysis(
        "attribution.conversions",
        { ...domain, conversion: noFilter },
        { shape: "time-series" },
      ),
    );
    expect(values(eventTrend.datasets[0])).toEqual([1, 1]);
  });

  it("keeps ordered path identities, Other, directional anchors and both session populations", async () => {
    const domain = {
      kind: "path",
      start: "page:/",
      direction: "backward",
      steps: 3,
      limit: 1,
    } as const;
    const result = await read(
      analysis("path.sessions", domain, {
        shape: "category-series",
        filter: 'geo.country eq "JP"',
      }),
    );
    expect(result.datasets[0]?.metadata).toMatchObject({
      truncated: true,
      completeness: "partial",
      provider: {
        totalSessions: 2,
        startedSessions: 2,
        sessions: 2,
        direction: "backward",
        omittedPaths: 1,
      },
    });
    const { kind: _kind, ...params } = domain;
    const [first, other] = result.datasets[0]!.rows;
    expect(unwrap(other?.key[0])).toBe("other");
    const summary = await api(handlePlannedSiteSessionPaths, params);
    const direct = await api(handlePlannedSiteSessionPaths, {
      ...params,
      filter: { type: "dsl", expression: 'geo.country eq "JP"' },
    });
    const agent = await mcp("session_paths", params);
    expect(agent).toMatchObject({ data: { sessions: summary.data.sessions } });
    const { steps, more } = direct.data.paths[0];
    expect(JSON.parse(String(unwrap(first?.key[0])))).toEqual([steps, more]);
    expect(unwrap(first?.values.more)).toBe(more);
  });

  it("persists a normal preset config and admits only the bound project's authorized report", async () => {
    const preset = CARD_PRESETS.find(({ id }) => id === "revenue-net")!;
    const prepared = instantiateCardPreset(
      preset,
      { source, currency: "USD" },
      { title: "Revenue", source: () => "Shop" },
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw Error("preset invalid");
    const config = makeConfig(prepared.card);
    expect(canvasConfigProblem(config)).toBe(null);
    const restored = normalizeDashboardConfig(
      serializeDashboardConfigV2(config)!,
      2,
    );
    expect(restored).toMatchObject({ ok: true, config });
    const access = await resolvePrincipalAnalysisProject(
      env,
      principal,
      source.siteId,
    );
    expect(access).not.toBeNull();
    expect(
      await resolvePrincipalAnalysisProject(env, principal, "outside"),
    ).toBeNull();
    const loaded = await readPrincipalAnalysisCards(
      env,
      access!,
      config,
      "r1",
      { cardIds: [prepared.card.id], timeRange },
      new AbortController().signal,
    );
    expect(loaded).toMatchObject({
      ok: true,
      data: { cards: [{ cardId: prepared.card.id, data: { status: "ok" } }] },
    });
    const denied = await read(
      analysis("path.sessions", { kind: "path" }, { siteId: "outside" }),
    );
    expect(denied.queries[0]).toMatchObject({
      status: "error",
      code: "capability-denied",
    });
    await expect(
      executeCanvasFixed(
        env,
        siteQueryContext(source.siteId, "public-share"),
        {
          type: "session_paths",
          subject: { type: "site", id: source.siteId },
          timeRange,
          params: {
            definitionId: "path.sessions",
            shape: "scalar",
            domain: { kind: "path" },
            interval: "day",
          },
        },
        { nowMs: NOW, signal: new AbortController().signal },
      ),
    ).rejects.toThrow("capability-denied");
  });
});

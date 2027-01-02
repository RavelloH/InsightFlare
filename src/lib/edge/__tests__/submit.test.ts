// @vitest-environment node
import { DEFAULT_TRACKER_FEATURE_SETTINGS } from "@insightflare/sdk-config/plugin-settings";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { COLLECT_BATCH_LIMITS } from "@insightflare/sdk-core/collect-batch-v1";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { handleCollectRequest } from "@/lib/edge/collector/collect";
import {
  handleSubmitOptionsRequest,
  handleSubmitRequest,
} from "@/lib/edge/collector/submit";
import type * as SiteSettingsStoreModule from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import type * as SiteSettingsModule from "@/lib/site-settings";
import { pluginSettings } from "@/test/plugins";

// Holds what KV may contain; the real reader brings it up to date.
const readSettings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/sites/settings-store", async () => {
  const actual = await vi.importActual<typeof SiteSettingsStoreModule>(
    "@/lib/edge/sites/settings-store",
  );
  const { normalizeSiteTrackingConfig } = await vi.importActual<
    typeof SiteSettingsModule
  >("@/lib/site-settings");
  return {
    ...actual,
    readSiteTrackingConfig: async (...args: unknown[]) => {
      const stored: unknown = await readSettings(...args);
      return stored && normalizeSiteTrackingConfig(stored);
    },
  };
});
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const settings = {
  siteId: "site-1",
  siteDomain: "example.com",
  allowedHostnames: [],
  trackingStrength: "strong",
  trackQueryParams: true,
  trackHash: true,
  domainWhitelist: [],
  pathBlacklist: [],
  respectPrivacySignals: true,
};
const fetchMock = vi.fn();
const env = {
  INGEST_DO: { idFromName: vi.fn(), get: vi.fn() },
  REQUEST_ANALYTICS: {
    writeDataPoint: vi.fn<(point: { blobs: string[] }) => void>(),
  },
  SITE_SETTINGS_KV: {},
  MAIN_SECRET: "main-secret",
  TRACKER_SDK: "v7",
};
const IP = "203.0.113.10";
const context = { hostname: "example.com", pathname: "/pricing" };

type Rec = Record<string, unknown>;
function records(): Rec[] {
  const at = Date.now();
  return [
    {
      kind: "pageview",
      recordId: "pv-1",
      occurredAt: at,
      context,
      visitId: "visit-1",
      startedAt: at,
      visitorId: "client-visitor",
      navigation: "initial",
    },
    {
      kind: "event",
      recordId: "ev-1",
      occurredAt: at,
      context,
      name: "signup",
      properties: { plan: "pro" },
      identity: { kind: "visit", visitId: "visit-1" },
    },
    {
      kind: "visibility",
      recordId: "vis-1",
      occurredAt: at,
      context,
      visitId: "visit-1",
      revision: 1,
      state: "hidden",
    },
    {
      kind: "performance",
      recordId: "perf-1",
      occurredAt: at,
      context,
      visitId: "visit-1",
      revision: 2,
      metrics: { ttfb: 12.5, fcp: null, lcp: 40, cls: null, inp: null },
    },
    {
      kind: "identify",
      recordId: "id-1",
      occurredAt: at,
      context,
      visitId: "visit-1",
      revision: 3,
      userId: null,
    },
    {
      kind: "leave",
      recordId: "leave-1",
      occurredAt: at,
      context,
      visitId: "visit-1",
      revision: 4,
      reason: "pagehide",
      durationMs: 1500,
    },
  ];
}
async function batch(recs: Rec[] = records(), overrides: Rec = {}) {
  return {
    version: 1,
    siteId: "site-1",
    records: recs,
    ...overrides,
  };
}
function req(
  body: unknown,
  init: {
    origin?: string;
    collectorUrl?: string;
    headers?: Record<string, string>;
    raw?: BodyInit;
    cf?: unknown;
  } = {},
) {
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": IP,
    "user-agent": CHROME_UA,
    ...init.headers,
  });
  if (init.origin) headers.set("origin", init.origin);
  const request = new Request(
    init.collectorUrl ?? "https://collector.test/submit",
    {
      method: "POST",
      headers,
      body:
        init.raw ?? (typeof body === "string" ? body : JSON.stringify(body)),
    },
  );
  return Object.defineProperty(request, "cf", { value: init.cf });
}
/** Submit, then wait for the delivery left running behind the response. */
async function submitAndSettle(request: Request, env: Env) {
  const work: Promise<unknown>[] = [];
  const response = await handleSubmitRequest(request, env, {
    waitUntil: (promise: Promise<unknown>) => void work.push(promise),
  } as unknown as ExecutionContext);
  await Promise.all(work);
  return response;
}
const submit = (request: Request) => submitAndSettle(request, env as never);
type Sent = { url: string; body: Record<string, any> };
function sent(): Sent[] {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String((init as RequestInit).body)),
  }));
}
async function expectPublic(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as Rec;
  expect(body.error).toBe(code);
  expect(fetchMock).not.toHaveBeenCalled();
  return body;
}

beforeEach(() => {
  vi.useRealTimers();
  readSettings.mockReset();
  readSettings.mockResolvedValue(settings);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("ok", { status: 202 }));
  env.INGEST_DO.idFromName.mockReset().mockReturnValue("do-id");
  env.INGEST_DO.get.mockReset().mockReturnValue({ fetch: fetchMock });
  env.REQUEST_ANALYTICS.writeDataPoint.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("/submit version-independent contract", () => {
  it("applies one privacy signal rule to every browser record, including the legacy endpoint", async () => {
    const current = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, notFound: true },
    };
    const recs = records();
    const payload = await batch([
      ...recs,
      { ...recs[1], recordId: "direct", identity: { kind: "standalone" } },
      {
        ...recs[1],
        name: "#404",
        recordId: "strict-observation",
        properties: { detection: "app", requestedPath: "/renamed" },
      },
    ]);
    const privacy = { dnt: "1", "sec-gpc": "1" };
    const send = async (headers?: Record<string, string>) => {
      fetchMock.mockClear();
      const response = await submit(req(payload, { headers }));
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    };

    const legacy = async () => {
      fetchMock.mockClear();
      await handleCollectRequest(
        req(
          {
            kind: "pageview",
            siteId: "site-1",
            visitId: "legacy",
            ...context,
          },
          { collectorUrl: "https://collector.test/collect", headers: privacy },
        ),
        env as never,
        { waitUntil: vi.fn() } as never,
      );
    };
    const cmp = {
      provider: "explicit",
      category: "analytics",
      timeoutMs: 10000,
    } as const;

    for (const trackerFeatures of [
      current.trackerFeatures,
      { ...current.trackerFeatures, cmp },
    ]) {
      const site = { ...current, trackerFeatures };
      readSettings.mockResolvedValue(site);
      await send();
      expect(sent()).toHaveLength(8);
      for (const headers of [
        { dnt: "1" },
        { "sec-gpc": "1" },
        privacy,
      ] as Record<string, string>[]) {
        await send(headers);
        expect(sent()).toHaveLength(0);
      }
      await legacy();
      expect(fetchMock).not.toHaveBeenCalled();

      // A site that turned the signals off keeps strict observations too.
      readSettings.mockResolvedValue({ ...site, respectPrivacySignals: false });
      await send(privacy);
      expect(sent()).toHaveLength(8);
      expect(JSON.stringify(sent())).toContain("strict-observation");
      await legacy();
      expect(sent()).toHaveLength(1);
      expect(sent()[0].body.client.visitId).toBe("legacy");
    }
  });
  it("removes URL parts the site does not record, after checking the rules", async () => {
    const recs = (records() as { context: object }[]).map((record) => ({
      ...record,
      context: {
        ...record.context,
        query: "?token=secret",
        hash: "#section",
        referrerUrl: "https://ref.test/from?token=secret#section",
      },
    }));
    const payload = await batch(recs);
    const send = async (
      site: Partial<SiteSettingsModule.SiteTrackingConfig>,
    ) => {
      fetchMock.mockClear();
      readSettings.mockResolvedValue({ ...settings, ...site });
      expect((await submit(req(payload))).status).toBe(204);
      return fetchMock.mock.calls.length ? JSON.stringify(sent()) : "";
    };
    const kept = await send({ trackQueryParams: true, trackHash: true });
    expect(kept).toContain("token=secret");
    expect(kept).toContain("#section");
    const noQuery = await send({ trackQueryParams: false, trackHash: true });
    expect(noQuery).not.toContain("token=secret");
    expect(noQuery).toContain("https://ref.test/from#section");
    const neither = await send({ trackQueryParams: false, trackHash: false });
    expect(neither).toContain('"https://ref.test/from"');
    expect(neither).not.toMatch(/token=secret|#section/);
    // An older page that still sends the parameter is still blocked by it.
    expect(
      await send({
        trackQueryParams: false,
        blockingRules: [{ version: 2, data: { queryParameters: ["token"] } }],
      }),
    ).toBe("");
  });
  it("projects both v7 ordinary identities without rewriting system and legacy events", async () => {
    // A real migrated SQLite D1 handles the replay preflight. Inspect the
    // forwarded facts: the public empty 204 is deliberately not a receipt.
    const db = createMigratedDatabase();
    try {
      const configured = { ...env, DB: createSqliteD1Database(db) } as never;
      const rules = {
        rules: [
          {
            from: "signup",
            to: "signup_public",
            fields: [
              {
                from: "plan",
                to: "tier",
                values: [{ from: "pro", to: "paid" }],
              },
            ],
          },
        ],
      };
      readSettings.mockResolvedValue({
        ...settings,
        autoTrackOutboundLinks: true,
        ingestEventRules: rules,
      });
      const at = Date.now();
      const properties = { plan: "pro", channel: "newsletter" };
      const observation = {
        domain: "docs.example",
        url: "https://docs.example/guide",
      };
      const base = { ...records()[1], occurredAt: at, properties };
      const payload = await batch([
        { ...base, recordId: "linked" },
        { ...base, recordId: "standalone", identity: { kind: "standalone" } },
        {
          ...base,
          recordId: "observed",
          name: "#outbound_click",
          properties: observation,
          identity: { kind: "standalone" },
        },
      ]);
      const modern = req(payload, { origin: "https://example.com" });
      const submitted = await submitAndSettle(modern, configured);
      expect(submitted.status).toBe(204);
      expect(sent()).toHaveLength(3);
      expect(sent()[0]).toMatchObject({
        url: "https://ingest.internal/ingest",
        body: {
          client: {
            eventName: "signup_public",
            eventData: { tier: "paid" },
            eventId: "linked",
            visitId: "visit-1",
          },
        },
      });
      expect(sent()[0].body.client.eventData).toEqual({ tier: "paid" });
      for (const [index, eventId, name, systemId, data] of [
        [1, "standalone", "signup_public", null, { tier: "paid" }],
        [2, "observed", "#outbound_click", -100, observation],
      ] as const) {
        const forwarded = sent()[index];
        expect(forwarded.url).toBe("https://ingest.internal/events");
        const [fact] = forwarded.body.events;
        expect(fact).toMatchObject({
          eventId,
          name,
          systemId,
          source: "browser",
          visitId: null,
        });
        expect(JSON.parse(fact.properties)).toEqual(data);
      }
      fetchMock.mockClear();
      const legacy = req(
        {
          kind: "custom_event",
          siteId: "site-1",
          visitId: "legacy-visit",
          eventName: "signup",
          eventData: properties,
          ...context,
        },
        {
          origin: "https://example.com",
          collectorUrl: "https://collector.test/collect",
        },
      );
      const forwarded = await handleCollectRequest(legacy, configured, {
        waitUntil: vi.fn(),
      } as never);
      expect(forwarded.status).toBe(204);
      expect(sent()).toHaveLength(1);
      expect(sent()[0].url).toBe("https://ingest.internal/ingest");
      expect(sent()[0].body.client.eventName).toBe("signup");
      expect(sent()[0].body.client.eventData).toEqual(properties);
    } finally {
      db.close();
    }
  });

  it("snapshots rules, checks both sides, and only normalizes attributable v7 context", async () => {
    readSettings.mockResolvedValue({
      ...settings,
      pathBlacklist: ["/private-raw", "/private-alias"],
      ingestPathRules: {
        pathAliases: [
          { from: "/private-raw", to: "/allowed" },
          { from: "/blocked-by-output", to: "/private-alias" },
          { from: "/pricing", to: "/products" },
        ],
      },
    });
    const [pageview, event] = records();
    const recs = [
      pageview,
      event,
      {
        ...pageview,
        recordId: "raw-block",
        visitId: "blocked1",
        context: { ...context, pathname: "/private-raw" },
      },
      {
        ...pageview,
        recordId: "output-block",
        visitId: "blocked2",
        context: { ...context, pathname: "/blocked-by-output" },
      },
      { ...event, recordId: "standalone", identity: { kind: "standalone" } },
    ];
    const response = await submit(
      req(await batch(recs), { origin: "https://example.com" }),
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(readSettings).toHaveBeenCalledTimes(1);
    const [visit, linked, loose] = sent();
    expect(sent()).toHaveLength(3);
    expect(visit.body).toMatchObject({
      exactPriorVisit: true,
      client: { visitId: "visit-1", pathname: "/products", kind: "pageview" },
    });
    expect(linked.body).toMatchObject({
      client: {
        eventId: "ev-1",
        visitId: "visit-1",
        eventName: "signup",
        pathname: "/products",
        eventData: { plan: "pro" },
      },
    });
    expect(loose.body.events[0]).toMatchObject({
      eventId: "standalone",
      visitId: null,
      name: "signup",
    });
    expect(JSON.stringify(loose.body)).not.toMatch(/products|pricing/);
    expect(visit.body.request.body).not.toContain("/pricing");
    expect(
      JSON.stringify(env.REQUEST_ANALYTICS.writeDataPoint.mock.calls),
    ).not.toMatch(
      /private-raw|private-alias|blocked-by-output|pricing|products/,
    );
  });

  it("uses numeric path rules once per v7 batch, with both raw and output blocking", async () => {
    readSettings.mockResolvedValue({
      ...settings,
      pathBlacklist: ["/products/5", "/cart/:id"],
      ingestPathRules: {
        pathAliases: [],
        numericPathRules: [
          { from: "/products/{id}", to: "/products/:id" },
          { from: "/cart/{id}", to: "/cart/:id" },
        ],
      },
    });
    const [pageview, event] = records();
    const page = (id: string, pathname: string) => ({
      ...pageview,
      visitId: id,
      recordId: "page-" + id,
      context: { ...context, pathname },
    });
    const response = await submit(
      req(
        await batch([
          page("visit-1", "/products/18"),
          { ...event, context: { ...context, pathname: "/products/18" } },
          page("raw-block", "/products/5"),
          page("output-block", "/cart/42"),
          page("unmatched", "/products/abc"),
        ]),
        { origin: "https://example.com" },
      ),
    );
    expect(response.status).toBe(204);
    expect(readSettings).toHaveBeenCalledTimes(1);
    const forwarded = sent();
    expect(
      forwarded.map(({ body }) => [
        body.client.kind,
        body.client.visitId,
        body.client.pathname,
      ]),
    ).toEqual([
      ["pageview", "visit-1", "/products/:id"],
      ["pageview", "unmatched", "/products/abc"],
      ["custom_event", "visit-1", "/products/:id"],
    ]);
    expect(forwarded[0].body.request.body).not.toContain("/products/18");
    expect(
      JSON.stringify(env.REQUEST_ANALYTICS.writeDataPoint.mock.calls),
    ).not.toMatch(/products|cart/);
  });

  it.each([
    {
      label: "exact",
      source: "/library/checklist",
      normalized: "/library/review",
      pathAliases: [{ from: "/library/checklist", to: "/library/review" }],
      numericPathRules: [],
    },
    {
      label: "numeric",
      source: "/library/23",
      normalized: "/library/:id",
      pathAliases: [],
      numericPathRules: [{ from: "/library/{id}", to: "/library/:id" }],
    },
  ])(
    "authorizes every supplied v7 path in the $label policy",
    async ({ source, normalized, pathAliases, numericPathRules }) => {
      const configured = {
        ...settings,
        autoTrackOutboundLinks: true,
        trackerFeatures: {
          ...DEFAULT_TRACKER_FEATURE_SETTINGS,
          notFound: true,
        },
        ingestPathRules: { pathAliases, numericPathRules },
      };
      const withPath = (record: Rec): Rec => ({
        ...record,
        context: { ...context, pathname: source },
      });
      const [pv, ordinary, ...lifecycle] = records().map(withPath);
      const outboundProperties = {
        domain: "docs.example",
        url: "https://docs.example/guide",
      };
      const outbound = {
        ...ordinary,
        recordId: "linked-observation",
        name: "#outbound_click",
        properties: outboundProperties,
      };
      const alternate = {
        ...ordinary,
        context: { ...context, pathname: "/not-found" },
        recordId: "missing-document",
        name: "#404",
        properties: { detection: "app", requestedPath: source },
      };
      const items = [
        pv,
        ordinary,
        outbound,
        {
          ...ordinary,
          recordId: "standalone-policy-event",
          identity: { kind: "standalone" },
        },
        {
          ...outbound,
          recordId: "standalone-policy-observation",
          identity: { kind: "standalone" },
        },
        alternate,
        ...lifecycle,
      ];
      // One issued token is kept across updates to the site settings.
      const body = await batch(items);
      const send = () => submit(req(body, { origin: "https://example.com" }));
      readSettings.mockResolvedValue(configured);
      expect((await send()).status).toBe(204);
      expect(readSettings).toHaveBeenCalledTimes(1);
      const accepted = sent();
      expect(accepted).toHaveLength(items.length);
      expect(
        accepted.find(({ body }) => body.client?.kind === "pageview")?.body
          .client.pathname,
      ).toBe(normalized);
      expect(
        accepted.find(({ body }) => body.client?.eventId === "ev-1")?.body
          .client.pathname,
      ).toBe(normalized);
      const linked = accepted.find(
        ({ body }) => body.client?.eventId === "linked-observation",
      );
      expect(linked?.body.client).toMatchObject({
        pathname: normalized,
        eventName: "#outbound_click",
        eventData: outboundProperties,
      });
      const missing = accepted.find(
        ({ body }) => body.client?.eventId === "missing-document",
      );
      expect(missing?.body.client).toMatchObject({
        pathname: "/not-found",
        eventData: alternate.properties,
      });
      for (const row of lifecycle) {
        expect(
          accepted.find(({ body }) => body.client?.kind === row.kind)?.body
            .client.pathname,
        ).toBe(source);
      }
      const independent = accepted.flatMap(({ body }) => body.events ?? []);
      expect(independent).toMatchObject([
        {
          eventId: "standalone-policy-event",
          name: "signup",
          visitId: null,
        },
        {
          eventId: "standalone-policy-observation",
          name: "#outbound_click",
          systemId: -100,
          visitId: null,
        },
      ]);
      expect(JSON.parse(independent[1].properties)).toEqual(outboundProperties);

      for (const blockedPath of [source, normalized]) {
        readSettings.mockResolvedValue({
          ...configured,
          pathBlacklist: [blockedPath],
        });
        fetchMock.mockClear();
        const response = await send();
        expect(response.status).toBe(204);
        expect(await response.text()).toBe("");
        expect(fetchMock).not.toHaveBeenCalled();
      }
      expect(readSettings).toHaveBeenCalledTimes(3);
      // Private transport telemetry may report the disposition, not its input.
      expect(
        JSON.stringify(env.REQUEST_ANALYTICS.writeDataPoint.mock.calls),
      ).not.toMatch(
        /\/library|missing-document|linked-observation|standalone-policy/,
      );
    },
  );

  it("keeps the existing URL and previous Visit behavior if a dormant settings key is present", async () => {
    const legacy = {
      ...settings,
      urlParameterPolicy: {
        query: { mode: "allow", keep: ["utm_source"], redact: [] },
      },
    };
    readSettings.mockResolvedValueOnce(legacy);
    const [pv] = records();
    const contextWithUrl = {
      ...context,
      query: "?fixture=visible",
      hash: "#panel=details",
    };
    const response = await submit(
      req(await batch([{ ...pv, context: contextWithUrl }]), {
        origin: "https://example.com",
        headers: { referer: "https://example.com/prior?fixture=ordinary" },
      }),
    );
    expect(response.status).toBe(204);
    const [observed] = sent();
    expect(observed.body.client).toMatchObject(contextWithUrl);
    expect(observed.body.request.headers.referer).toBe(
      "https://example.com/prior?fixture=ordinary",
    );
    expect(observed.body).not.toHaveProperty("exactPriorVisit");
  });

  it("preserves legacy forwarding and rejects malformed alias configuration without relaxing blocking", async () => {
    readSettings.mockResolvedValue({
      ...settings,
      pathBlacklist: ["/restricted"],
      ingestPathRules: { pathAliases: [{ from: "/pricing", to: "/products" }] },
    });
    const legacy = req(
      {
        kind: "pageview",
        siteId: "site-1",
        visitId: "legacy",
        ...context,
      },
      {
        origin: "https://example.com",
        collectorUrl: "https://collector.test/collect",
      },
    );
    await handleCollectRequest(
      legacy,
      env as never,
      { waitUntil: vi.fn() } as never,
    );
    expect(sent()[0].body.client.pathname).toBe("/pricing");
    expect(sent()[0].body).not.toHaveProperty("exactPriorVisit");
    fetchMock.mockClear();
    const [pv] = records();
    readSettings.mockResolvedValue({
      ...settings,
      pathBlacklist: ["/restricted"],
      ingestPathRules: {
        pathAliases: [
          { from: "/restricted", to: "/allowed" },
          { from: "/allowed", to: "/restricted" },
        ],
      },
    });
    await submit(
      req(
        await batch([
          pv,
          {
            ...pv,
            visitId: "bad",
            recordId: "bad",
            context: { ...context, pathname: "/restricted" },
          },
        ]),
      ),
    );
    expect(sent()).toHaveLength(1);
    expect(sent()[0].body.client.pathname).toBe("/pricing");
  });

  it.each([
    {},
    { TRACKER_SDK: "v6" },
    { TRACKER_SDK: "v7", INGEST_ENGINE: "v1" },
    { TRACKER_SDK: "v7", INGEST_ENGINE_V2_SITES: "another-site" },
  ])(
    "keeps preflight and authenticated submits available: %j",
    async (legacy) => {
      const config = { ...env, TRACKER_SDK: undefined, ...legacy } as never;
      const preflight = await handleSubmitOptionsRequest(
        new Request("https://collector.test/submit", { method: "OPTIONS" }),
        config,
      );
      expect(preflight.status).toBe(204);
      const response = await submitAndSettle(req(await batch()), config);
      expect(response.status).toBe(204);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    },
  );
});

describe("POST /submit success and mapping", () => {
  it("forwards RUM diagnostics separately from the measured metrics", async () => {
    const record = records().find(({ kind }) => kind === "performance")!;
    const quality = {
      version: 2 as const,
      sdkBuild: "0123456789abcdef",
      documentAgeMs: 1000,
      inpAnomaly: {
        startTimeMs: 200,
        durationMs: 1_998_593_992,
        documentAgeMs: 920,
      },
    };
    const response = await submit(req(await batch([{ ...record, quality }])));
    expect(response.status).toBe(204);
    expect(sent()[0].body.client).toMatchObject({
      kind: "performance",
      performance: { ttfb: 12.5, lcp: 40 },
      performanceQuality: quality,
    });
  });

  it("answers before delivery and keeps the remaining records going in order", async () => {
    const release: (() => void)[] = [];
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) =>
          release.push(() => resolve(new Response("ok", { status: 202 }))),
        ),
    );
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const response = await handleSubmitRequest(
      req(await batch()),
      env as never,
      { waitUntil } as unknown as ExecutionContext,
    );
    expect(response.status).toBe(204);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const total = records().length;
    for (let index = 0; index < total; index++) {
      await vi.waitFor(() => expect(release).toHaveLength(index + 1));
      release[index]();
    }
    await waitUntil.mock.calls[0][0];
    const kinds = sent().map(({ body }) => body.client.kind);
    expect(kinds).toHaveLength(total);
    expect(kinds[0]).toBe("pageview");
    expect(kinds.at(-1)).toBe("leave");
  });

  it("passes verified UA hints through the existing collector and ingest contract", async () => {
    const page = records()[0];
    const uaClientHints = {
      mobile: false,
      platform: "Windows",
      platformVersion: "19.0.0",
      formFactors: ["Desktop"],
    };
    page.context = { ...context, uaClientHints };
    const response = await submit(
      req(await batch([page]), { origin: "https://example.com" }),
    );
    expect(response.status).toBe(204);
    expect(sent()[0].body.client.uaClientHints).toEqual(uaClientHints);
  });
  it("returns an empty 204 and maps every record kind to the existing ingest path", async () => {
    const response = await submit(
      req(await batch(), { origin: "https://example.com" }),
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://example.com",
    );
    const calls = sent();
    expect(calls.every((c) => c.url === "https://ingest.internal/ingest")).toBe(
      true,
    );
    // Pageview first, leave last, other kinds keep their relative order.
    expect(calls.map((c) => c.body.client.kind)).toEqual([
      "pageview",
      "custom_event",
      "visibility",
      "performance",
      "identify",
      "leave",
    ]);
    const [pv, ev, vis, perf, identify, leave] = calls.map(
      (c) => c.body.client,
    );
    expect(pv).toMatchObject({
      siteId: "site-1",
      visitId: "visit-1",
      visitorId: "client-visitor",
      hostname: "example.com",
      pathname: "/pricing",
    });
    expect(ev).toMatchObject({
      visitId: "visit-1",
      eventId: "ev-1",
      eventName: "signup",
      eventData: { plan: "pro" },
    });
    expect(vis).toMatchObject({ visibilityState: "hidden", revision: 1 });
    // Unmeasured metrics are absent (null), never zero.
    expect(perf.performance).toEqual({ ttfb: 12.5, lcp: 40 });
    expect(perf.revision).toBe(2);
    expect(identify).toMatchObject({
      userId: "",
      clearUser: true,
      revision: 3,
    });
    expect(leave).toMatchObject({
      exitReason: "pagehide",
      durationMs: 1500,
      revision: 4,
    });
    for (const c of calls) {
      expect(c.body.client.collectToken).toBeUndefined();
      expect(c.body.trace.source).toBe("submit");
    }
  });

  it("accepts a sendBeacon style body (text/plain Blob) the same way", async () => {
    const body = JSON.stringify(await batch());
    const response = await submit(
      req(body, {
        headers: { "content-type": "text/plain;charset=UTF-8" },
        raw: new Blob([body], { type: "application/json" }),
        origin: "https://example.com",
      }),
    );
    expect(response.status).toBe(204);
    expect(sent()).toHaveLength(6);
  });

  it("does not grant CORS access to an opaque Origin", async () => {
    const origin = "null";
    const preflight = await handleSubmitOptionsRequest(
      new Request("https://collector.test/submit", {
        method: "OPTIONS",
        headers: { origin },
      }),
      env as never,
    );
    const rejected = await submit(req("{", { origin }));
    for (const response of [preflight, rejected]) {
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(
        response.headers.get("access-control-allow-credentials"),
      ).toBeNull();
      expect(response.headers.get("vary")).toBe("Origin");
    }
    expect(preflight.status).toBe(204);
    await expectPublic(rejected, 400, "invalid_envelope");
  });

  it("answers CORS preflight like /collect", async () => {
    const response = await handleSubmitOptionsRequest(
      new Request("https://collector.test/submit", {
        method: "OPTIONS",
        headers: { origin: "https://Example.com/path" },
      }),
      env as never,
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://example.com",
    );
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    );
  });

  it("sends a standalone event to /events as a Visit-less browser event", async () => {
    const at = Date.now();
    const response = await submit(
      req(
        await batch([
          {
            kind: "event",
            recordId: "solo-1",
            occurredAt: at,
            context,
            name: "newsletter",
            properties: { list: "weekly" },
            identity: {
              kind: "standalone",
              visitorId: "v-9",
              sessionId: "s-9",
              userId: "u-9",
            },
          },
        ]),
        { origin: "https://example.com" },
      ),
    );
    expect(response.status).toBe(204);
    const [call] = sent();
    expect(call.url).toBe("https://ingest.internal/events");
    expect(call.body.siteId).toBe("site-1");
    expect(call.body.events).toHaveLength(1);
    expect(call.body.events[0]).toMatchObject({
      v: 1,
      eventId: "solo-1",
      name: "newsletter",
      systemId: null,
      properties: '{"list":"weekly"}',
      source: "browser",
      visitId: null,
      sessionId: "s-9",
      visitorId: "v-9",
      userId: "u-9",
      sequence: null,
    });
    // Server authority: receivedAt is the server clock, never client input.
    expect(call.body.events[0].receivedAt).toBeGreaterThanOrEqual(at);
  });

  it("replaces a standalone visitor ID the tracking strength refuses", async () => {
    readSettings.mockResolvedValue({ ...settings, trackingStrength: "weak" });
    await submit(
      req(
        await batch([
          {
            kind: "event",
            recordId: "solo-2",
            occurredAt: Date.now(),
            context,
            name: "newsletter",
            properties: {},
            identity: {
              kind: "standalone",
              visitorId: "v-9",
              sessionId: "s-9",
            },
          },
        ]),
      ),
    );
    const event = sent()[0].body.events[0];
    expect(event.visitorId).not.toBe("v-9");
    expect(event.visitorId).toMatch(/^[0-9a-f]{64}$/);
    expect(event.sessionId).toBeNull();
  });

  it("retains no client session without an accepted visitor and accepts JSON text", async () => {
    readSettings.mockResolvedValue({ ...settings, trackingStrength: "weak" });
    const response = await submit(
      req(
        await batch([
          {
            kind: "event",
            recordId: "solo-3",
            occurredAt: Date.now(),
            context,
            name: "newsletter",
            properties: {},
            identity: { kind: "standalone", sessionId: "session-only" },
          },
        ]),
        {
          origin: "https://example.com",
          headers: { "content-type": "text/plain;charset=UTF-8" },
        },
      ),
    );
    expect(response.status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      visitId: null,
      visitorId: null,
      sessionId: null,
    });
  });

  it("applies the tracking strength to pageview visitor IDs through the shared path", async () => {
    readSettings.mockResolvedValue({ ...settings, trackingStrength: "weak" });
    await submit(req(await batch()));
    expect(sent()[0].body.client.visitorId).toBe("");
  });

  it.each([
    ["an unknown place", undefined, false],
    ["the EU", { country: "DE", isEUCountry: "1" }, false],
    ["outside the EU", { country: "US" }, true],
  ])(
    "uses a stored ID from %s only when smart tracking allows it",
    async (_name, cf, kept) => {
      readSettings.mockResolvedValue({
        ...settings,
        trackingStrength: "smart",
      });
      const event = {
        kind: "event",
        recordId: "solo-4",
        occurredAt: Date.now(),
        context,
        name: "newsletter",
        properties: {},
        identity: {
          kind: "standalone",
          visitorId: "client-visitor",
          sessionId: "s-9",
        },
      };
      await submit(req(await batch([records()[0], event]), { cf }));
      const [pageview, standalone] = sent();
      expect(pageview.body.client.visitorId).toBe(kept ? "client-visitor" : "");
      const { visitorId, sessionId } = standalone.body.events[0];
      expect(visitorId).toEqual(
        kept ? "client-visitor" : expect.stringMatching(/^[0-9a-f]{64}$/),
      );
      expect(sessionId).toBe(kept ? "s-9" : null);
    },
  );
});

describe("POST /submit public validation", () => {
  it("rejects invalid JSON, invalid UTF-8, empty bodies and duplicate keys", async () => {
    await expectPublic(await submit(req("{")), 400, "invalid_envelope");
    await expectPublic(
      await submit(req("", { raw: new Uint8Array([0xff, 0xfe, 0x7b]) })),
      400,
      "invalid_envelope",
    );
    await expectPublic(
      await submit(
        new Request("https://collector.test/submit", { method: "POST" }),
      ),
      400,
      "invalid_envelope",
    );
    const text = JSON.stringify(await batch());
    await expectPublic(
      await submit(req(text.replace("{", '{"siteId":"other",'))),
      400,
      "invalid_envelope",
    );
    // Duplicate key hidden inside a record is also refused.
    await expectPublic(
      await submit(
        req(
          text.replace('"recordId":"pv-1"', '"recordId":"x","recordId":"pv-1"'),
        ),
      ),
      400,
      "invalid_envelope",
    );
  });

  it("reports unsupported versions, oversize bodies and too many records", async () => {
    await expectPublic(
      await submit(req(await batch(records(), { version: 2 }))),
      400,
      "unsupported_version",
    );
    await expectPublic(
      await submit(
        req("", { raw: "x".repeat(COLLECT_BATCH_LIMITS.maxBodyBytes + 1) }),
      ),
      413,
      "batch_too_large",
    );
    const many = Array.from({ length: 21 }, (_, i) => ({
      ...records()[1],
      recordId: `e-${i}`,
    }));
    await expectPublic(
      await submit(req(await batch(many))),
      413,
      "batch_too_large",
    );
  });

  it("returns 422 with only index/field/code and ingests nothing from a partly bad batch", async () => {
    const recs = records();
    recs[2] = { ...recs[2], revision: 0 };
    const body = await expectPublic(
      await submit(req(await batch(recs))),
      422,
      "invalid_records",
    );
    expect(body.issues).toEqual([
      { index: 2, field: "revision", code: "invalid_field" },
    ]);
  });

  it("rejects invalid event properties with 422", async () => {
    const recs = records();
    recs[1] = {
      ...recs[1],
      properties: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
    };
    await expectPublic(
      await submit(req(await batch(recs))),
      422,
      "invalid_records",
    );
  });
});

describe("POST /submit private stage is invisible to the client", () => {
  async function silent(setup: () => void, origin = "https://example.com") {
    const baseline = await submit(req(await batch(), { origin }));
    const baselineBody = await baseline.text();
    fetchMock.mockClear();
    setup();
    const response = await submit(req(await batch(), { origin }));
    expect(response.status).toBe(baseline.status);
    expect(await response.text()).toBe(baselineBody);
    expect(response.status).toBe(204);
  }

  it("applies the site's settings to what its plugins send", async () => {
    const stored = async (
      plugins: Parameters<typeof pluginSettings>[0],
      name: string,
      properties: Rec,
      site: Rec = {},
      headers?: Record<string, string>,
    ) => {
      fetchMock.mockClear();
      readSettings.mockResolvedValue({
        ...settings,
        ...site,
        plugins: pluginSettings(plugins),
      });
      const body = await batch([{ ...records()[1], name, properties }]);
      expect((await submit(req(body, { headers }))).status).toBe(204);
      return sent()[0]?.body.client;
    };
    const links = { hosts: ["shop.example.com"], excludePaths: ["/admin/"] };
    const text = "Read more";
    const outbound = {
      url: "https://docs.example/guide",
      domain: "docs.example",
      text,
    };
    const internal = { path: "/docs", target: "same_tab", text };
    const file = { path: "/files/a.pdf", host: "cdn.example" };
    const time = {
      activeMs: 1000,
      visibleMs: 2500,
      idleMs: 1500,
      endReason: "route",
      method: "activity_timeout",
    };
    const field = {
      form: "order",
      field: "size",
      type: "select",
      changed: true,
      focusMs: 900,
      refocusCount: 0,
    };
    const video = { provider: "html5", type: "video" };
    const watched = {
      provider: "youtube",
      type: "video",
      videoId: "jNQXAC9IVRw",
      playedMs: 5000,
      watchedPercent: 26,
      completed: false,
    };
    const installed = { source: "app_confirmed" };
    const webMcp = {
      toolKeys: ["search_docs"],
      recordErrors: false,
      maxConcurrent: 2,
      maxPerMinute: 10,
    };
    const call = {
      toolKey: "search_docs",
      outcome: "failure",
      invocation: "app_adapter",
    };
    /** [plugin, its settings, event, what is sent, what is kept] */
    const cases: [string, object | true, string, Rec, Rec | undefined][] = [
      ["outbound", { recordText: true }, "#outbound_click", outbound, outbound],
      [
        "outbound",
        { recordText: false },
        "#outbound_click",
        { ...outbound, url: outbound.url + "?token=1" },
        { url: outbound.url, domain: outbound.domain },
      ],
      [
        "outbound",
        { recordText: true },
        "#outbound_click",
        { url: "https://example.com/a", domain: "example.com" },
        undefined,
      ],
      [
        "internalLinks",
        { ...links, recordText: true },
        "#internal_click",
        { ...internal, host: "shop.example.com" },
        { ...internal, host: "shop.example.com" },
      ],
      [
        "internalLinks",
        { ...links, recordText: false },
        "#internal_click",
        internal,
        { path: "/docs", target: "same_tab" },
      ],
      [
        "internalLinks",
        { ...links, recordText: true },
        "#internal_click",
        { ...internal, host: "else.example" },
        undefined,
      ],
      [
        "internalLinks",
        { ...links, recordText: true },
        "#internal_click",
        { ...internal, path: "/admin/users" },
        undefined,
      ],
      [
        "fileDownloads",
        { extensions: ["pdf"], excludePaths: [] },
        "#file_download",
        { ...file, extension: "pdf", name: "ann@mail.example" },
        { ...file, extension: "pdf" },
      ],
      [
        "fileDownloads",
        { extensions: ["pdf"], excludePaths: ["/files/"] },
        "#file_download",
        file,
        undefined,
      ],
      [
        "contactLinks",
        { channels: ["email"] },
        "#contact_click",
        { channel: "email", name: "support" },
        { channel: "email", name: "support" },
      ],
      [
        "contactLinks",
        { channels: ["email"] },
        "#contact_click",
        { channel: "phone" },
        undefined,
      ],
      [
        "shareTracking",
        { channels: ["x"] },
        "#share",
        { channel: "x", action: "intent", path: "/post" },
        { channel: "x", action: "intent", path: "/post" },
      ],
      [
        "shareTracking",
        { channels: ["x"] },
        "#share",
        { channel: "native", action: "completed" },
        undefined,
      ],
      [
        "anchorNavigation",
        { recordText: false },
        "#anchor_navigation",
        { anchor: "install", text },
        { anchor: "install" },
      ],
      [
        "elementClick",
        { selectors: [], recordText: false },
        "#element_click",
        { type: "button", name: "buy", text: "Buy", group: "plans" },
        { type: "button", name: "buy", group: "plans" },
      ],
      [
        "elementImpression",
        { selectors: [], threshold: 50, minVisibleMs: 1000 },
        "#element_impression",
        { name: "hero", visibleRatio: 60 },
        { name: "hero", visibleRatio: 60 },
      ],
      [
        "engagement",
        { idleTimeoutMs: 30000, minSegmentMs: 1000 },
        "#engagement",
        time,
        time,
      ],
      [
        "notFound",
        { paths: [] },
        "#404",
        { detection: "app", requestedPath: "/moved" },
        { detection: "app", requestedPath: "/moved" },
      ],
      [
        "formInteraction",
        true,
        "#form_start",
        { form: "signup", action: "/a?token=1", hesitationMs: 5 },
        { form: "signup", action: "/a", hesitationMs: 5 },
      ],
      [
        "formInteraction",
        true,
        "#form_submit",
        { index: 1, outcome: "abandon", lastField: "ann@mail.example" },
        { index: 1, outcome: "abandon" },
      ],
      ["formField", { excludeFields: ["topic"] }, "#form_field", field, field],
      [
        "formField",
        { excludeFields: ["size"] },
        "#form_field",
        field,
        undefined,
      ],
      [
        "fileSelection",
        { recordSize: false },
        "#file_select",
        { field: "cv", category: "image", count: 1, size: "over_100mb" },
        { field: "cv", category: "image", count: 1 },
      ],
      [
        "clipboard",
        { recordText: true },
        "#copy",
        { type: "text", text: "Call 138 0013 8000", length: 18 },
        { type: "text", length: 18 },
      ],
      [
        "clipboard",
        { recordText: false },
        "#copy",
        { type: "code", text: "npm install", length: 11 },
        { type: "code", length: 11 },
      ],
      [
        "uiInteraction",
        { recordText: false },
        "#ui_interaction",
        { type: "tab", action: "select", text },
        { type: "tab", action: "select" },
      ],
      [
        "printTracking",
        true,
        "#print",
        { name: "invoice" },
        { name: "invoice" },
      ],
      [
        "networkConnectivity",
        { minOfflineMs: 1000 },
        "#network_change",
        { offlineMs: 1000 },
        { offlineMs: 1000 },
      ],
      [
        "networkConnectivity",
        { minOfflineMs: 1000 },
        "#network_change",
        { offlineMs: 999 },
        undefined,
      ],
      [
        "htmlMedia",
        { types: ["video"] },
        "#media_start",
        { ...video, src: "/intro.mp4?token=1", title: "Tour" },
        { ...video, src: "/intro.mp4", title: "Tour" },
      ],
      [
        "htmlMedia",
        { types: ["audio"] },
        "#media_start",
        { ...video, durationMs: 9000 },
        undefined,
      ],
      ["youtube", true, "#media_end", watched, watched],
      ["vimeo", true, "#media_end", watched, undefined],
      ["pwa", true, "#pwa_install", { source: "app_confirmed" }, installed],
      [
        "webMcp",
        webMcp,
        "#webmcp_call",
        { ...call, errorCode: "timeout" },
        call,
      ],
      [
        "webMcp",
        webMcp,
        "#webmcp_call",
        { ...call, toolKey: "other" },
        undefined,
      ],
    ];
    for (const [plugin, config, name, properties, kept] of cases) {
      const on = { [plugin]: config };
      const row = await stored(on, name, properties);
      const label = `${name} ${JSON.stringify(properties)}`;
      expect(row?.eventData, label).toEqual(kept);
      if (!kept) continue;
      // Tied to the visit and the real page, like any other event.
      expect(row, label).toMatchObject({
        eventName: name,
        visitId: "visit-1",
        pathname: "/pricing",
      });
      // Never while the plugin is off or the visitor objects, but blocking
      // rules for other pages do not matter.
      const off = { [plugin]: false } as never;
      expect(await stored(off, name, properties), label).toBeUndefined();
      expect(
        await stored(on, name, properties, {}, { dnt: "1" }),
        label,
      ).toBeUndefined();
      expect(
        await stored(on, name, properties, { pathBlacklist: ["/private"] }),
        label,
      ).toBeDefined();
      expect(
        await stored(on, name, properties, { pathBlacklist: ["/pricing"] }),
        label,
      ).toBeUndefined();
    }
    // The page a visitor meant may be one that must not be recorded.
    expect(
      await stored(
        { notFound: { paths: [] } },
        "#404",
        { detection: "app", requestedPath: "/private" },
        { pathBlacklist: ["/private"] },
      ),
    ).toBeUndefined();
  });

  it.each([
    ["#internal_click", { path: "/docs?x=1", target: "same_tab", href: "x" }],
    ["#file_download", { host: "example.com" }],
    ["#contact_click", { channel: "email", address: "a@b.co" }],
    ["#share", { channel: "x", action: "liked" }],
    ["#anchor_navigation", { anchor: "" }],
    ["#element_click", { name: "buy" }],
    ["#element_impression", { visibleRatio: 60 }],
    ["#engagement", { activeMs: 1000, visibleMs: 900, idleMs: -100 }],
    ["#404", { status: 404, detection: "router" }],
    ["#form_submit", { formKey: "signup", outcome: "attempt" }],
    ["#form_field", { field: "email", type: "email", value: "a@b.co" }],
    ["#file_select", { category: "image", count: 1, name: "cv.pdf" }],
    ["#copy", { type: "text", length: 0 }],
    ["#print", { action: "dialog_opened" }],
    ["#network_change", { state: "online", previous: "offline" }],
    ["#ui_interaction", { componentKey: "faq", action: "expand" }],
    ["#media_start", { provider: "youtube", type: "video", videoId: "x" }],
    ["#media_progress", { provider: "html5", type: "video", milestone: 25 }],
    ["#pwa_install", { source: "app_confirmed", url: "private" }],
    ["#webmcp_call", { toolKey: "a", outcome: "success", arguments: "x" }],
  ])("refuses a malformed %s", async (name, properties) => {
    const body = await batch([{ ...records()[1], name, properties }]);
    await expectPublic(await submit(req(body)), 422, "invalid_records");
  });

  it("applies the site's search settings and cleans the term again", async () => {
    const siteSearch = { ...DEFAULT_SITE_SEARCH, excludePaths: ["/admin/"] };
    const enabled = (part = {}, site = {}) => ({
      ...settings,
      ...site,
      plugins: pluginSettings({ siteSearch: { ...siteSearch, ...part } }),
    });
    const search = {
      ...records()[1],
      name: "#site_search",
      properties: { method: "url", query: "refund policy", resultCount: 0 },
    };
    /** What is stored for one search, or undefined if it is not. */
    const stored = async (
      stored: unknown,
      record: Rec = {},
      headers?: Record<string, string>,
    ) => {
      fetchMock.mockClear();
      readSettings.mockResolvedValue(stored);
      const body = await batch([{ ...search, ...record }]);
      expect((await submit(req(body, { headers }))).status).toBe(204);
      return sent()[0]?.body.client;
    };

    expect(await stored(settings)).toBeUndefined();
    // It belongs to the visit and the real page, like any other event.
    expect(await stored(enabled())).toMatchObject({
      visitId: "visit-1",
      pathname: "/pricing",
      eventName: "#site_search",
      eventData: search.properties,
    });
    for (const header of ["sec-gpc", "dnt"])
      expect(await stored(enabled(), {}, { [header]: "1" })).toBeUndefined();

    const data = async (config: unknown, properties: Rec) =>
      (await stored(config, { properties }))?.eventData;
    expect(await data(enabled(), { method: "url", query: "a@b.co" })).toEqual({
      method: "url",
    });
    expect(
      await data(enabled(), { method: "url", query: " Refund  Policy" }),
    ).toEqual({ method: "url", query: "refund policy" });
    // Pages keep running an older script after a change of settings.
    expect(
      await data(enabled({ recordQuery: false }), search.properties),
    ).toEqual({ method: "url", resultCount: 0 });
    const typed = { method: "input", query: "refund" };
    expect(await data(enabled(), typed)).toEqual(typed);
    expect(await data(enabled({ instant: false }), typed)).toBeUndefined();

    // Rules look at the page itself and no longer stop every search.
    const blocked = enabled({}, { pathBlacklist: ["/private"] });
    expect(await stored(blocked)).toBeDefined();
    for (const [config, pathname] of [
      [blocked, "/private"],
      [enabled(), "/admin/users"],
    ] as const)
      expect(
        await stored(config, { context: { ...context, pathname } }),
      ).toBeUndefined();

    fetchMock.mockClear();
    for (const properties of [
      { method: "url", state: "results" },
      { method: "url", query: "" },
      { method: "url", query: "x".repeat(101) },
      { method: "url", resultCount: -1 },
      { method: "other" },
      {},
    ])
      await expectPublic(
        await submit(req(await batch([{ ...search, properties }]))),
        422,
        "invalid_records",
      );
  });

  it("keeps a search without a visit as a standalone event", async () => {
    readSettings.mockResolvedValue({
      ...settings,
      plugins: pluginSettings({ siteSearch: DEFAULT_SITE_SEARCH }),
    });
    const search = {
      ...records()[1],
      name: "#site_search",
      identity: { kind: "standalone" },
      properties: { method: "app", query: "138 0013 8000" },
    };
    await submit(req(await batch([search])));
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#site_search",
      systemId: -115,
      visitId: null,
      properties: '{"method":"app"}',
    });
  });

  it("applies the site's settings again to forwarded events", async () => {
    const stored = async (
      plugins: Parameters<typeof pluginSettings>[0],
      bridge: string,
      name: string,
      properties: Rec,
      headers?: Record<string, string>,
    ) => {
      fetchMock.mockClear();
      readSettings.mockResolvedValue({
        ...settings,
        plugins: pluginSettings(plugins),
      });
      const body = await batch([{ ...records()[1], bridge, name, properties }]);
      expect((await submit(req(body, { headers }))).status).toBe(204);
      return sent()[0]?.body.client;
    };
    const layer = {
      layerName: "dataLayer",
      mode: "auto",
      excludeEvents: ["heartbeat"],
      rules: [],
    };
    const rules = [
      {
        source: "sign up",
        target: "signup",
        fields: [
          { from: "plan.name", to: "plan", type: "enum", values: ["pro"] },
          { from: "phone", to: "phone", type: "string" },
        ],
      },
    ];
    const customDom = {
      rules: [
        { ...rules[0], source: "if:analytics:x", fixed: { area: "docs" } },
      ],
    };
    const shop = { layerName: "dataLayer", recordValue: false };
    const sentFields = { plan: "pro", email: "a@b.co", phone: "13800138000" };
    /** [plugin, its settings, event, what is sent, what is kept] */
    const cases: [string, object, string, Rec, Rec | undefined][] = [
      ["dataLayer", layer, "signup", sentFields, { plan: "pro" }],
      ["dataLayer", layer, "heartbeat", {}, undefined],
      [
        "dataLayer",
        { ...layer, mode: "mapped", rules },
        "signup",
        { ...sentFields, extra: 1 },
        { plan: "pro" },
      ],
      [
        "dataLayer",
        { ...layer, mode: "mapped", rules },
        "other",
        {},
        undefined,
      ],
      [
        "commerce",
        shop,
        "purchase",
        {
          value: 5,
          orderId: "T-1",
          items: [{ name: "Shirt", price: 5, coupon: "X" }],
        },
        { itemCount: 1, items: [{ name: "Shirt" }] },
      ],
      ["commerce", shop, "signup", {}, undefined],
      [
        "customDom",
        customDom,
        "signup",
        { plan: "free", area: "forged" },
        { area: "docs" },
      ],
      ["customDom", customDom, "other", {}, undefined],
    ];
    for (const [plugin, config, name, properties, kept] of cases) {
      const on = { [plugin]: config };
      const label = `${plugin} ${name}`;
      const row = await stored(on, plugin, name, properties);
      expect(row?.eventData, label).toEqual(kept);
      if (!kept) continue;
      expect(row, label).toMatchObject({
        eventName: name,
        visitId: "visit-1",
        pathname: "/pricing",
      });
      expect(await stored({}, plugin, name, properties), label).toBeUndefined();
      expect(
        await stored(on, plugin, name, properties, { dnt: "1" }),
        label,
      ).toBeUndefined();
    }
  });

  it("writes transport-only diagnostics for admitted and blocked event records", async () => {
    const source = records()[1];
    readSettings.mockResolvedValue({
      ...settings,
      pathBlacklist: ["/local-blocked"],
    });
    const recs = [
      {
        ...source,
        recordId: "private-id-admitted",
        name: "private-event-admitted",
        context: {
          ...context,
          pathname: "/local-admitted/secret?personal=hidden#secret",
        },
      },
      {
        ...source,
        recordId: "private-id-blocked",
        name: "private-event-blocked",
        context: { ...context, pathname: "/local-blocked" },
        identity: { kind: "standalone", visitorId: "client-visitor" },
      },
    ];
    const response = await submit(
      req(await batch(recs), {
        collectorUrl: "https://collector.test/submit?transport-secret=hidden",
        headers: {
          referer: "https://example.com/referer-secret?personal=hidden",
        },
      }),
    );
    expect(response.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const points = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls.map(
      ([point]) => point,
    );
    expect(points).toHaveLength(2);
    expect(points.map((point) => point.blobs[7])).toEqual(["", ""]);
    expect(
      points.map(
        (point) => (JSON.parse(point.blobs[19]) as Rec).requestPathname,
      ),
    ).toEqual(["/submit", "/submit"]);
    expect(points[1].blobs[1]).toBe("custom_block");
    expect(JSON.stringify(points)).not.toMatch(
      /local-(admitted|blocked)|transport-secret|referer-secret|private-(id|event)|visit-1|personal/,
    );
  });

  it("reads one site policy per request and checks attached and standalone context independently", async () => {
    const attached = records()[1];
    const standalone = {
      ...attached,
      recordId: "standalone-policy",
      identity: { kind: "standalone", visitorId: "client-visitor" },
    };
    const onPath = (record: Rec, pathname: string, recordId: string) => ({
      ...record,
      context: { ...context, pathname },
      recordId,
    });
    const recs = [
      onPath(attached, "/pricing", "blocked-attached"),
      onPath(standalone, "/pricing", "blocked-standalone"),
      onPath(attached, "/docs", "allowed-attached"),
      onPath(standalone, "/docs", "allowed-standalone"),
    ];
    readSettings
      .mockResolvedValueOnce({ ...settings, pathBlacklist: ["/pricing"] })
      .mockResolvedValue({ ...settings, pathBlacklist: ["/docs"] });

    const first = await submit(req(await batch(recs)));
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(sent().map((call) => call.url)).toEqual([
      "https://ingest.internal/ingest",
      "https://ingest.internal/events",
    ]);
    expect(sent()[0].body.client.eventId).toBe("allowed-attached");
    expect(sent()[1].body.events[0].eventId).toBe("allowed-standalone");
    expect(sent()[1].body.events[0].name).toBe(sent()[0].body.client.eventName);
    expect(JSON.parse(sent()[1].body.events[0].properties)).toEqual(
      sent()[0].body.client.eventData,
    );

    fetchMock.mockClear();
    const second = await submit(req(await batch(recs)));
    expect(second.status).toBe(204);
    expect(await second.text()).toBe("");
    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(sent()[0].body.client.eventId).toBe("blocked-attached");
    expect(sent()[1].body.events[0].eventId).toBe("blocked-standalone");
  });

  it("repeats failed settings reads once for the whole batch", async () => {
    vi.useFakeTimers();
    const settled = async () => {
      const response = submit(req(await batch()));
      await vi.advanceTimersByTimeAsync(10_000);
      return response;
    };
    readSettings.mockRejectedValueOnce(new Error("unavailable"));
    expect((await settled()).status).toBe(204);
    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    readSettings.mockReset().mockRejectedValue(new Error("unavailable"));
    fetchMock.mockClear();
    const outage = await settled();
    expect(outage.status).toBe(204);
    expect(await outage.text()).toBe("");
    expect(readSettings).toHaveBeenCalledTimes(3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not reread the settings of an unknown site", async () => {
    readSettings.mockResolvedValue(null);
    expect((await submit(req(await batch()))).status).toBe(204);
    expect(readSettings).toHaveBeenCalledTimes(1);
  });

  it("repeats a failed delivery before it goes on with the next record", async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error("Network connection lost."));
    const response = submit(req(await batch()));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await response).status).toBe(204);
    const kinds = sent().map(({ body }) => body.client.kind);
    expect(kinds).toHaveLength(7);
    expect(kinds.slice(0, 3)).toEqual(["pageview", "pageview", "custom_event"]);
    expect(sent()[1]).toEqual(sent()[0]);
  });

  it("limits the time that a batch spends on a longer outage", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    let last = started;
    fetchMock.mockImplementation(async () => {
      last = Date.now();
      throw new Error("Network connection lost.");
    });
    const response = submit(req(await batch()));
    await vi.advanceTimersByTimeAsync(60_000);
    await response;
    expect(last - started).toBeLessThanOrEqual(6_000);
    // Every record is still tried.
    expect(new Set(sent().map(({ body }) => body.client.kind)).size).toBe(6);
  });

  it("tries the other records in time if a connection is lost slowly", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const times: number[] = [];
    fetchMock.mockImplementation(async (_url, init: RequestInit) => {
      times.push(Date.now() - started);
      const { client } = JSON.parse(String(init.body)) as {
        client: { kind: string };
      };
      if (client.kind === "pageview") {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        throw new Error("Network connection lost.");
      }
      return new Response("ok", { status: 202 });
    });
    const response = submit(req(await batch()));
    await vi.advanceTimersByTimeAsync(60_000);
    await response;
    expect(sent().map(({ body }) => body.client.kind)).toEqual([
      "pageview",
      "pageview",
      "custom_event",
      "visibility",
      "performance",
      "identify",
      "leave",
    ]);
    expect(Math.max(...times)).toBeLessThanOrEqual(20_000);
    // The wait does not make the later records look older than they were.
    expect(new Set(sent().map(({ body }) => body.request.receivedAt))).toEqual(
      new Set([started]),
    );
  });

  it("drops blocked paths with an identical 204", async () => {
    await silent(() =>
      readSettings.mockResolvedValue({
        ...settings,
        pathBlacklist: ["/pricing"],
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops records for unknown sites with an identical 204", async () => {
    await silent(() => readSettings.mockResolvedValue(null));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops records whose context hostname disagrees with the Origin", async () => {
    await silent(() => undefined, "https://evil.example");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("matches trailing-dot FQDNs and mixed-case hostnames between Origin and record context", async () => {
    const trailingContextBatch = await batch(
      records().map((record) => ({
        ...record,
        context: {
          ...(record.context as Rec),
          hostname: "Example.COM.",
        },
      })),
    );
    const responseFromCanonicalOrigin = await submit(
      req(trailingContextBatch, { origin: "https://example.com" }),
    );
    expect(responseFromCanonicalOrigin.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    fetchMock.mockClear();
    const responseFromTrailingOrigin = await submit(
      req(await batch(), { origin: "https://Example.COM." }),
    );
    expect(responseFromTrailingOrigin.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("preserves referrer blocking for standalone and visit-linked SDK records across same-site, external, raw, and normalized values", async () => {
    readSettings.mockResolvedValue({
      ...settings,
      blockingRules: [
        {
          version: 2,
          data: { referrers: ["ads.example", "example.com"] },
        },
      ],
    });

    const pageviewRecord = records()[0]!;
    const visitEventRecord = records()[1]!;
    const standaloneContext: Rec = { ...(visitEventRecord.context as Rec) };
    delete standaloneContext.referrerUrl;
    const standaloneEventRecord: Rec = {
      ...visitEventRecord,
      recordId: "standalone-ref-check",
      identity: { kind: "standalone" },
      context: standaloneContext,
    };

    // Standalone SDK records naturally lack visit/referrerUrl (kernel.ts);
    // transport-visible Referer rules must still enforce for external and same-site values.
    for (const referer of [
      "https://ads.example/landing",
      "https://ADS.EXAMPLE./landing",
      "ADS.EXAMPLE.",
      "https://example.com/pricing",
      "https://EXAMPLE.COM./pricing",
    ]) {
      fetchMock.mockClear();
      const response = await submit(
        req(await batch([standaloneEventRecord]), {
          origin: "https://example.com",
          headers: { referer },
        }),
      );
      expect(response.status, referer).toBe(204);
      expect(fetchMock, referer).not.toHaveBeenCalled();
    }

    // Standalone SDK record with non-matching Referer is delivered to /events.
    fetchMock.mockClear();
    const allowedStandalone = await submit(
      req(await batch([standaloneEventRecord]), {
        origin: "https://example.com",
        headers: { referer: "https://partner.example/ok" },
      }),
    );
    expect(allowedStandalone.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent()[0]?.url).toBe("https://ingest.internal/events");

    // Visit-linked records preserve header-first precedence and payload referrerUrl fallback
    // for same-site, external, raw, and normalized values.
    const visitBlockedCases: Array<{
      readonly label: string;
      readonly record: Rec;
      readonly headers?: Record<string, string>;
      readonly referrerUrl?: string;
    }> = [
      {
        label: "visit pageview header-first transport Referer",
        record: pageviewRecord,
        headers: { referer: "https://ads.example/transport" },
        referrerUrl: "https://partner.example/ok",
      },
      {
        label: "visit event header-first same-site normalized Referer",
        record: visitEventRecord,
        headers: { referer: "https://EXAMPLE.COM./pricing" },
        referrerUrl: "https://partner.example/ok",
      },
      {
        label: "visit pageview payload external raw referrerUrl",
        record: pageviewRecord,
        referrerUrl: "https://ads.example/landing",
      },
      {
        label: "visit pageview payload external normalized referrerUrl",
        record: pageviewRecord,
        referrerUrl: "https://ADS.EXAMPLE./landing",
      },
      {
        label: "visit pageview payload same-site raw referrerUrl",
        record: pageviewRecord,
        referrerUrl: "https://example.com/internal",
      },
      {
        label: "visit event payload same-site normalized referrerUrl",
        record: visitEventRecord,
        referrerUrl: "https://EXAMPLE.COM./internal",
      },
    ];

    for (const testCase of visitBlockedCases) {
      fetchMock.mockClear();
      const response = await submit(
        req(
          await batch([
            {
              ...testCase.record,
              context: {
                ...(testCase.record.context as Rec),
                ...(testCase.referrerUrl !== undefined
                  ? { referrerUrl: testCase.referrerUrl }
                  : {}),
              },
            },
          ]),
          {
            origin: "https://example.com",
            headers: testCase.headers,
          },
        ),
      );
      expect(response.status, testCase.label).toBe(204);
      expect(fetchMock, testCase.label).not.toHaveBeenCalled();
    }

    // Visit-linked records with non-matching external referrer forward normally.
    fetchMock.mockClear();
    const allowedVisit = await submit(
      req(
        await batch([
          {
            ...pageviewRecord,
            context: {
              ...(pageviewRecord.context as Rec),
              referrerUrl: "https://partner.example/ok",
            },
          },
        ]),
        {
          origin: "https://example.com",
          headers: { referer: "https://partner.example/ok" },
        },
      ),
    );
    expect(allowedVisit.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent()[0]?.url).toBe("https://ingest.internal/ingest");
  });

  it("drops bot traffic with an identical 204", async () => {
    const response = await submit(
      req(await batch(), {
        origin: "https://example.com",
        headers: { "user-agent": "curl/8.0 Googlebot" },
      }),
    );
    expect(response.status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["response", "throw"])(
    "keeps private filter and downstream failure indistinguishable (%s)",
    async (failure) => {
      if (failure === "response")
        fetchMock.mockResolvedValue(new Response("down", { status: 503 }));
      // Not repeated, unlike other errors.
      else
        fetchMock.mockRejectedValue(
          Object.assign(new Error("down"), { overloaded: true }),
        );
      const init = { origin: "https://example.com" };
      const body = await batch();
      const describeResponse = async (response: Response) => {
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });
        return {
          status: response.status,
          body: await response.text(),
          headers,
        };
      };
      const eligible = await describeResponse(await submit(req(body, init)));
      const attempted = fetchMock.mock.calls.length;
      fetchMock.mockClear();
      readSettings.mockResolvedValue({
        ...settings,
        pathBlacklist: ["/pricing"],
      });
      const filtered = await describeResponse(await submit(req(body, init)));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(eligible).toEqual(filtered);
      expect(eligible.status).toBe(204);
      expect(eligible.body).toBe("");
      expect(attempted).toBe(6);
    },
  );

  it("ignores a downstream 202 'ignored' reply without leaking it", async () => {
    fetchMock.mockResolvedValue(
      new Response("ignored:waiting_for_visit", { status: 202 }),
    );
    const response = await submit(req(await batch()));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("forwards all six record kinds when pathname embeds a URL scheme", async () => {
    const embeddedContext = {
      hostname: "example.com",
      pathname: "/proxy/https://example.com/page",
    };
    const recs = records().map((record) => ({
      ...record,
      context: embeddedContext,
    }));

    const response = await submit(req(await batch(recs)));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    const forwarded = sent();
    expect(forwarded).toHaveLength(6);
    expect(forwarded.map((item) => item.body.client.kind)).toEqual([
      "pageview",
      "custom_event",
      "visibility",
      "performance",
      "identify",
      "leave",
    ]);
    for (const item of forwarded) {
      expect(item.body.client.pathname).toBe("/proxy/https:/example.com/page");
    }
  });
});
describe("/collect isolation", () => {
  it("does not let a legacy client set submit-only fields or the performance kind", async () => {
    const ctx = { waitUntil: vi.fn() };
    const legacy = (payload: Rec) => {
      const request = new Request("https://collector.test/collect", {
        method: "POST",
        headers: { "cf-connecting-ip": IP, "user-agent": CHROME_UA },
        body: JSON.stringify({
          siteId: "site-1",
          ...payload,
        }),
      });
      return handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );
    };
    await legacy({
      kind: "identify",
      visitId: "visit-1",
      userId: "",
      clearUser: true,
      revision: 5,
    });
    await legacy({
      kind: "visibility",
      visitId: "visit-1",
      visibilityState: "hidden",
      revision: 9,
    });
    await legacy({
      kind: "performance",
      visitId: "visit-1",
      performance: { lcp: 1 },
    });
    // identify with an empty user is not forwardable? It is forwarded, but the
    // submit-only fields are stripped; the performance kind is refused.
    const forwarded = sent().map((c) => c.body.client);
    expect(forwarded.some((c) => c.kind === "performance")).toBe(false);
    for (const client of forwarded) {
      expect(client.revision).toBeUndefined();
      expect(client.clearUser).toBeUndefined();
    }
  });
});

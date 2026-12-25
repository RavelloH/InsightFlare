// @vitest-environment node
import { DEFAULT_TRACKER_FEATURE_SETTINGS } from "@insightflare/sdk-config/plugin-settings";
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
  } = {},
) {
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": IP,
    "user-agent": CHROME_UA,
    ...init.headers,
  });
  if (init.origin) headers.set("origin", init.origin);
  return new Request(init.collectorUrl ?? "https://collector.test/submit", {
    method: "POST",
    headers,
    body: init.raw ?? (typeof body === "string" ? body : JSON.stringify(body)),
  });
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
        properties: {
          status: 404,
          detection: "router",
          requestedPath: "/renamed",
        },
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
    "authorizes every supplied v7 path in the $label policy without rewriting observation context",
    async ({ source, normalized, pathAliases, numericPathRules }) => {
      const configured = {
        ...settings,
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
        properties: { status: 404, detection: "router", requestedPath: source },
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
        pathname: source,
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

  it("never rejects the background work when the site policy cannot be read", async () => {
    readSettings.mockRejectedValue(new Error("settings unavailable"));
    await expect(submit(req(await batch()))).resolves.toMatchObject({
      status: 204,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only opted-in Engagement projection on an existing Visit", async () => {
    const visit = records()[0],
      row = {
        ...records()[1],
        name: "#engagement",
        identity: { kind: "visit", visitId: visit.visitId },
        context: {
          hostname: "example.com",
          pathname: "/__insightflare_path_withheld__",
        },
        properties: {
          activeMs: 1234,
          visibleMs: 2500,
          idleMs: 1266,
          endReason: "route",
          method: "activity_timeout",
        },
      };
    const send = async (r: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([r]), { headers }));
    expect((await send(row)).status).toBe(204);
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        engagement: {
          idleTimeoutMs: 30000,
          initialActivity: "require_activity",
          signals: ["pointer"],
          minSegmentMs: 1000,
          maxSegmentsPerView: 8,
        },
      },
    });
    expect((await send(row, { dnt: "1" })).status).toBe(204);
    expect((await send(row, { "sec-gpc": "1" })).status).toBe(204);
    for (const forged of [
      { ...row, properties: { ...row.properties, activeMs: 2501 } },
      { ...row, properties: { ...row.properties, idleMs: 0 } },
      { ...row, properties: { ...row.properties, rawActivity: "private" } },
      { ...row, identity: { kind: "standalone" } },
      { ...row, context: { ...row.context, pathname: "/private" } },
    ])
      await expectPublic(await send(forged), 422, "invalid_records");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(row)).status).toBe(204);
    expect(sent()[0].body.client).toMatchObject({
      eventName: "#engagement",
      visitId: visit.visitId,
      eventData: row.properties,
    });
  });

  it("accepts supplemental UI observations only with explicit site's allowlists and masked standalone facts", async () => {
    const anchorNavigation = {
      markers: [{ key: "configuration" }],
      allowApp: false,
      maxPerMinute: 10,
    };
    const uiInteraction = {
      components: [
        {
          key: "faq",
          type: "accordion" as const,
          actions: ["expand" as const],
          options: ["billing"],
          maxPerMinute: 12,
        },
      ],
    };
    const nav = {
      ...records()[1],
      name: "#anchor_navigation",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        anchorKey: "configuration",
        method: "link",
        action: "navigate",
      },
    };
    const ui = {
      ...nav,
      name: "#ui_interaction",
      properties: {
        componentKey: "faq",
        componentType: "accordion",
        action: "expand",
        method: "app",
        optionKey: "billing",
      },
    };
    const send = (r: Rec, headers?: Record<string, string>) =>
      batch([r]).then((b) => submit(req(b, { headers })));
    await send(nav);
    await send(ui);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        anchorNavigation,
        uiInteraction,
      },
    });
    await send(nav, { dnt: "1" });
    await send(ui, { "sec-gpc": "1" });
    await send({
      ...ui,
      properties: { ...ui.properties, optionKey: "private" },
    });
    await send({ ...nav, properties: { ...nav.properties, method: "app" } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await send({ ...ui, context: { ...ui.context, query: "private" } }))
        .status,
    ).toBe(422);
    expect(
      (
        await send({
          ...nav,
          identity: { kind: "standalone", visitorId: "private" },
        })
      ).status,
    ).toBe(422);
    expect((await send(nav)).status).toBe(204);
    expect((await send(ui)).status).toBe(204);
    expect(sent().map((x) => x.body.events[0].systemId)).toEqual([-128, -129]);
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

  it("accepts only projected context and identity for configured link observations", async () => {
    const enabled = {
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        internalLinks: {
          paths: ["/docs"],
          hosts: ["manual.example.com"],
          keys: [],
        },
        contactLinks: { channels: ["email"], keys: [] },
        shareTracking: { channels: ["native"], keys: [] },
      },
    };
    readSettings.mockResolvedValue(enabled);
    const defs = [
      [
        "#internal_click",
        -121,
        {
          path: "/docs",
          host: "manual.example.com",
          target: "same_tab",
          method: "link",
        },
      ],
      ["#contact_click", -122, { channel: "email", method: "link" }],
      [
        "#share",
        -123,
        { channel: "native", method: "marked_link", action: "intent" },
      ],
    ] as const;
    for (const [name, systemId, properties] of defs) {
      const entry = {
        ...records()[1],
        name,
        identity: { kind: "standalone" },
        context: {
          hostname: "example.com",
          pathname: "/__insightflare_path_withheld__",
        },
        properties,
      };
      const send = async (record: Rec = entry) =>
        submit(req(await batch([record])));
      fetchMock.mockClear();
      await expectPublic(
        await send({
          ...entry,
          context: { ...entry.context, query: "private" },
        }),
        422,
        "invalid_records",
      );
      await expectPublic(
        await send({
          ...entry,
          context: { ...entry.context, pathname: "/hidden" },
        }),
        422,
        "invalid_records",
      );
      await expectPublic(
        await send({
          ...entry,
          identity: { kind: "standalone", visitorId: "private" },
        }),
        422,
        "invalid_records",
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await send()).status).toBe(204);
      const sentEvent = sent()[0].body.events[0];
      expect(sentEvent).toMatchObject({ name, systemId, source: "browser" });
      expect(JSON.parse(sentEvent.properties)).toEqual(properties);
    }
  });

  it("rechecks the exact projected outbound pair privately under current site policy", async () => {
    const url = "https://docs.example/guide";
    const strict = {
      ...settings,
      autoTrackOutboundLinks: true,
      pageUrlHookEnabled: true,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        outboundUrlHookTargets: [url, "https://other.example/landing"],
      },
    };
    readSettings.mockResolvedValue(strict);
    const entry = {
      ...records()[1],
      name: "#outbound_click",
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: { url, domain: "docs.example" },
      identity: { kind: "standalone" },
    };
    async function send(event: Rec, headers?: Record<string, string>) {
      const response = await submit(
        req(await batch([event]), {
          origin: "https://example.com",
          headers,
        }),
      );
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    }
    for (const target of [
      "https://other.example/guide",
      "https://docs.example/landing",
      url + "?private=1",
      url + "#private",
      "https://docs.example:9443/guide",
    ]) {
      await send({
        ...entry,
        properties: { url: target, domain: new URL(target).hostname },
      });
    }
    await send({ ...entry, context });
    await send({
      ...entry,
      context: {
        ...entry.context,
        referrerUrl: "https://secret.example/hidden",
      },
    });
    await send({
      ...entry,
      identity: { kind: "standalone", sessionId: "do-not-collect" },
    });
    await send(entry, { dnt: "1" });
    await send(entry, { "sec-gpc": "1" });
    readSettings.mockResolvedValue({
      ...strict,
      autoTrackOutboundLinks: false,
    });
    await send(entry);
    readSettings.mockResolvedValue({ ...strict, pageUrlHookEnabled: false });
    await send(entry);
    readSettings.mockResolvedValue({ ...strict, pathBlacklist: ["/private"] });
    await send(entry);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(strict);
    await send(entry);
    const event = sent()[0].body.events[0];
    expect(event).toMatchObject({
      name: "#outbound_click",
      systemId: -100,
      source: "browser",
    });
    expect(JSON.parse(event.properties)).toEqual(entry.properties);
    fetchMock.mockClear();
    // No strict setting: existing recorded destinations still use the old contract.
    readSettings.mockResolvedValue({
      ...settings,
      autoTrackOutboundLinks: true,
    });
    await send({
      ...entry,
      context,
      properties: { url: url + "?query=legacy", domain: "docs.example" },
    });
    expect(JSON.parse(sent()[0].body.events[0].properties).url).toBe(
      url + "?query=legacy",
    );
  });

  it("authorizes download intent against the site config before forwarding to LogDO", async () => {
    const record = {
      ...records()[1],
      identity: { kind: "standalone" },
      name: "#file_download",
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        external: true,
        method: "link",
        host: "cdn.example",
        extension: "pdf",
      },
    };
    const enabled = {
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        fileDownloads: true,
      },
    };
    const send = async (
      entry: Rec = record,
      headers?: Record<string, string>,
    ) => submit(req(await batch([entry]), { headers }));
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send(record, { dnt: "1" })).status).toBe(204);
    expect((await send(record, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...record,
          properties: { ...record.properties, fileKey: "unapproved" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...record,
          properties: { ...record.properties, extension: "jpg" },
        })
      ).status,
    ).toBe(204);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    await expectPublic(
      await send({
        ...record,
        properties: { ...record.properties, path: "/private/report.pdf" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...record,
        context: { ...record.context, query: "secret" },
      }),
      422,
      "invalid_records",
    );
    expect((await send()).status).toBe(204);
    expect(sent().map((entry) => entry.url)).toEqual([
      "https://ingest.internal/events",
    ]);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#file_download",
      systemId: -103,
      source: "browser",
    });
  });

  it("accepts only minimal registered 404 observations for an opted-in site", async () => {
    const marker = {
      ...records()[1],
      name: "#404",
      properties: {
        status: 404,
        detection: "router",
        requestedPath: "/docs/moved",
      },
    };
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, notFound: true },
    };
    const send = async (record: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([record]), { headers }));
    // As with other private policy, disabled and opt-out both stay empty 204.
    expect((await send(marker)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send(marker, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(marker, { dnt: "1" })).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue({
      ...enabled,
      pathBlacklist: ["/docs/moved"],
    });
    expect((await send(marker)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    await expectPublic(
      await send({
        ...marker,
        context: { ...context, title: "private title" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...marker,
        properties: { ...marker.properties, privateValue: "hidden" },
      }),
      422,
      "invalid_records",
    );
    expect((await send(marker)).status).toBe(204);
    const direct = {
      ...marker,
      recordId: "no-parent",
      identity: { kind: "standalone" },
    };
    expect((await send(direct)).status).toBe(204);
    expect(sent().map((call) => call.url)).toEqual([
      "https://ingest.internal/ingest",
      "https://ingest.internal/events",
    ]);
    expect(sent()[0].body.client.eventName).toBe("#404");
    expect(sent()[1].body.events[0]).toMatchObject({
      name: "#404",
      systemId: -102,
      source: "browser",
      visitId: null,
    });
  });

  it("authorizes approved copy records per site, enforces private context and rejects stale keys", async () => {
    const r = {
      ...records()[1],
      name: "#copy",
      identity: { kind: "standalone" },
      properties: {
        elementKey: "snippet",
        contentType: "code",
        method: "native",
      },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
    };
    const send = async (rec: Rec = r, headers?: Record<string, string>) =>
      submit(req(await batch([rec]), { headers }));
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    const enabled = {
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        clipboard: { rules: [{ key: "snippet", type: "code" }] },
      },
    };
    readSettings.mockResolvedValue(enabled);
    expect((await send(r, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...r,
          properties: { ...r.properties, elementKey: "private" },
        })
      ).status,
    ).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await send({ ...r, context: { ...r.context, query: "private" } }))
        .status,
    ).toBe(422);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#copy",
      systemId: -108,
      source: "browser",
      visitId: null,
    });
  });

  it("requires configured-path 404s to match the current site setting", async () => {
    const observation = {
      ...records()[1],
      name: "#404",
      context: { hostname: "example.com", pathname: "/404" },
      properties: { status: 404, detection: "configured_path" },
    };
    const settingsWithPaths = (configuredPaths: string[]) => ({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        notFound: { configuredPaths },
      },
    });
    const send = async () => submit(req(await batch([observation])));
    readSettings.mockResolvedValue(settingsWithPaths(["/missing"]));
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(settingsWithPaths(["/404"]));
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.client.eventName).toBe("#404");
  });

  it("drops withheld-path 404 observations when updated site rules need the original path", async () => {
    const observation = {
      ...records()[1],
      name: "#404",
      recordId: "hidden-path-observation",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: { status: 404, detection: "router" },
    } as Rec;
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, notFound: true },
    };
    const send = async () => submit(req(await batch([observation])));
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#404",
      systemId: -102,
      visitId: null,
    });
  });

  it("keeps each explicitly integrated remote media provider separately authorized", async () => {
    const c = {
      mediaKeys: ["intro_video"],
      mediaTypes: ["video" as const],
      milestones: [],
      reportPause: false,
    };
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, youtube: c },
    });
    const send = async (provider: string, props = {}) =>
      submit(
        req(
          await batch([
            {
              ...records()[1],
              name: "#media_start",
              identity: { kind: "standalone" },
              context: {
                hostname: "example.com",
                pathname: "/__insightflare_path_withheld__",
              },
              properties: {
                provider,
                mediaType: "video",
                mediaKey: "intro_video",
                ...props,
              },
            },
          ]),
        ),
      );
    expect((await send("vimeo")).status).toBe(204);
    expect((await send("html5")).status).toBe(204);
    expect((await send("youtube", { mediaKey: "private_video" })).status).toBe(
      204,
    );
    await expectPublic(
      await send("youtube", { accessToken: "private" }),
      422,
      "invalid_records",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send("youtube")).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      systemId: -110,
      name: "#media_start",
      visitId: null,
    });
  });

  it("requires closed media schema and current HTML player policy before forwarding", async () => {
    const htmlMedia = {
      mediaKeys: ["intro_video"],
      mediaTypes: ["video" as const],
      milestones: [25 as const],
      reportPause: false,
    };
    const marker = {
      ...records()[1],
      name: "#media_progress",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        provider: "html5",
        mediaKey: "intro_video",
        mediaType: "video",
        milestone: 25,
        durationMs: 4000,
        positionMs: 1000,
      },
    };
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, htmlMedia },
    };
    const send = async (record: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([record]), { headers }));
    expect((await send(marker)).status).toBe(204);
    readSettings.mockResolvedValue(enabled);
    expect((await send(marker, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: { ...marker.properties, provider: "youtube" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: { ...marker.properties, mediaKey: "other" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: { ...marker.properties, milestone: 50, positionMs: 2000 },
        })
      ).status,
    ).toBe(204);
    const { milestone: _, ...pause } = marker.properties;
    expect(
      (await send({ ...marker, name: "#media_pause", properties: pause }))
        .status,
    ).toBe(204);
    for (const forged of [
      {
        ...marker,
        properties: {
          ...marker.properties,
          src: "https://private.test/source",
        },
      },
      { ...marker, properties: { ...marker.properties, positionMs: 999 } },
      { ...marker, properties: { ...marker.properties, positionMs: 4001 } },
      { ...marker, identity: { kind: "visit", visitId: "secret" } },
      { ...marker, context: { ...marker.context, title: "secret" } },
    ])
      await expectPublic(await send(forged), 422, "invalid_records");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(marker)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#media_progress",
      systemId: -112,
      source: "browser",
      visitId: null,
    });
  });

  it("enforces Site Search opt-in, exact schema, approved aliases and global rules", async () => {
    const marker = {
      ...records()[1],
      name: "#site_search",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        method: "form",
        searchKey: "docs",
        state: "no_results",
        resultCount: 0,
        query: "pricing_help",
      },
    };
    const siteSearch = {
      searchKeys: ["docs"],
      routes: [],
      terms: [{ term: "pricing guide", alias: "pricing_help" }],
    };
    const send = async (
      record: Rec = marker,
      headers?: Record<string, string>,
    ) => submit(req(await batch([record]), { headers }));
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, siteSearch },
    };
    expect((await send()).status).toBe(204);
    readSettings.mockResolvedValue(enabled);
    expect((await send(marker, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(marker, { dnt: "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: { ...marker.properties, query: "unreviewed" },
        })
      ).status,
    ).toBe(204);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    await expectPublic(
      await send({
        ...marker,
        properties: { ...marker.properties, state: "results" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...marker,
        properties: { ...marker.properties, term: "private raw" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...marker,
        context: { ...marker.context, query: "private" },
      }),
      422,
      "invalid_records",
    );
    expect((await send()).status).toBe(204);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#site_search",
      systemId: -115,
      source: "browser",
      properties: JSON.stringify(marker.properties),
    });
  });

  it("accepts only masked ordinary commerce intents matching the site quote policy", async () => {
    const commerce = {
      targets: { begin_checkout: "checkout_intent" },
      itemKeys: [],
      categories: [],
      maxPerMinute: 5,
      quoteCurrency: "JPY",
    };
    const item = {
      ...records()[1],
      name: "checkout_intent",
      bridge: "commerce",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_commerce__",
      },
      properties: { itemCount: 2, currency: "JPY", quotedValueMinor: 55 },
    };
    const send = (record: Rec, headers?: Record<string, string>) =>
      batch([record]).then((b) => submit(req(b, { headers })));
    await send(item);
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, commerce },
    });
    for (const properties of [
      { orderId: "secret" },
      { currency: "USD", quotedValueMinor: 42 },
      { quotedValueMinor: 7 },
      { itemKey: "private" },
    ])
      await send({ ...item, properties });
    await send(item, { "sec-gpc": "1" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(item)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "checkout_intent",
      visitId: null,
      source: "browser",
    });
  });
  it("leaves pre-existing same-path ordinary events unchanged without a bridge tag", async () => {
    const item = {
      ...records()[1],
      name: "ordinary",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_commerce__",
      },
      properties: { ordinary: true },
    };
    expect((await submit(req(await batch([item])))).status).toBe(204);
    expect(sent()[0].body.events[0].name).toBe("ordinary");
  });
  it("requires explicit site rules even when a Custom DOM marker was sent", async () => {
    const customDom = {
      maxPerMinute: 2,
      rules: [
        {
          source: "if:analytics:article_bookmark",
          target: "article_bookmark",
          fields: [
            {
              from: "state",
              to: "state",
              type: "enum",
              values: ["added", "removed"],
            },
          ],
          fixed: { area: "docs" },
        },
      ],
    };
    const item = {
      ...records()[1],
      bridge: "customDom",
      name: "article_bookmark",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_custom_dom__",
      },
      properties: { area: "docs", state: "added" },
    };
    const send = (r: Rec, headers?: Record<string, string>) =>
      batch([r]).then((b) => submit(req(b, { headers })));
    await send(item);
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        customDom: JSON.parse(JSON.stringify(customDom)),
      },
    });
    await send({ ...item, properties: { area: "other" } });
    await send({
      ...item,
      properties: { area: "docs", privateToken: "private" },
    });
    await send(item, { dnt: "1" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(item)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "article_bookmark",
      visitId: null,
      source: "browser",
    });
  });
  it("honors current Data Layer mappings on the masked route, without accepting unrelated private fields", async () => {
    const dataLayer = {
      rules: [
        {
          source: "sign_up",
          target: "signup_intent",
          fields: [
            {
              from: "method",
              to: "method",
              type: "enum",
              values: ["email", "social"],
            },
            { from: "count", to: "count", type: "count", max: 8 },
          ],
        },
      ],
      maxPerMinute: 2,
    } as const;
    const item = {
      ...records()[1],
      name: "signup_intent",
      bridge: "dataLayer",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_data_layer__",
      },
      properties: { method: "email" },
    };
    const send = (record: Rec, headers?: Record<string, string>) =>
      batch([record]).then((b) => submit(req(b, { headers })));
    expect((await send(item)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        dataLayer: JSON.parse(JSON.stringify(dataLayer)),
      },
    });
    for (const record of [
      { ...item, properties: { method: "other" } },
      { ...item, properties: { private: "no" } },
      { ...item, identity: { kind: "standalone", visitorId: "private" } },
      { ...item, context: { ...item.context, title: "private" } },
      { ...item, name: "not_mapped" },
    ])
      await send(record);
    await send(item, { dnt: "1" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(item)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "signup_intent",
      visitId: null,
    });
  });
  it("admits only enabled, allowlisted standalone WebMCP observations with a closed projection", async () => {
    const marker = {
      ...records()[1],
      name: "#webmcp_call",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        toolKey: "search_docs",
        outcome: "success",
        invocation: "app_adapter",
      },
    };
    const webMcp = {
      toolKeys: ["search_docs"],
      recordErrors: false,
      maxConcurrent: 2,
      maxPerMinute: 10,
    };
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, webMcp },
    };
    const send = async (record: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([record]), { headers }));
    expect((await send(marker)).status).toBe(204);
    readSettings.mockResolvedValue(enabled);
    expect((await send(marker, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(marker, { dnt: "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: { ...marker.properties, toolKey: "other" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...marker,
          properties: {
            ...marker.properties,
            outcome: "failure",
            errorCode: "execution",
          },
        })
      ).status,
    ).toBe(204);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send(marker)).status).toBe(204);
    readSettings.mockResolvedValue(enabled);
    for (const forged of [
      { ...marker, properties: { ...marker.properties, arguments: "private" } },
      { ...marker, properties: { ...marker.properties, errorCode: "private" } },
      {
        ...marker,
        properties: { ...marker.properties, durationMs: 86_400_001 },
      },
      { ...marker, context: { ...marker.context, title: "private" } },
      { ...marker, context: { ...marker.context, pathname: "/private" } },
      { ...marker, identity: { kind: "visit", visitId: "private" } },
      { ...marker, identity: { kind: "standalone", userId: "private" } },
    ])
      await expectPublic(await send(forged), 422, "invalid_records");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(marker)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#webmcp_call",
      systemId: -109,
      source: "browser",
      visitId: null,
    });
  });

  it("accepts only minimal registered 404 observations for an opted-in site", async () => {
    const marker = {
      ...records()[1],
      name: "#404",
      properties: {
        status: 404,
        detection: "router",
        requestedPath: "/docs/moved",
      },
    };
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, notFound: true },
    };
    const send = async (record: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([record]), { headers }));
    // As with other private policy, disabled and opt-out both stay empty 204.
    expect((await send(marker)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send(marker, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(marker, { dnt: "1" })).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue({
      ...enabled,
      pathBlacklist: ["/docs/moved"],
    });
    expect((await send(marker)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    await expectPublic(
      await send({
        ...marker,
        context: { ...context, title: "private title" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...marker,
        properties: { ...marker.properties, privateValue: "hidden" },
      }),
      422,
      "invalid_records",
    );
    expect((await send(marker)).status).toBe(204);
    const direct = {
      ...marker,
      recordId: "no-parent",
      identity: { kind: "standalone" },
    };
    expect((await send(direct)).status).toBe(204);
    expect(sent().map((call) => call.url)).toEqual([
      "https://ingest.internal/ingest",
      "https://ingest.internal/events",
    ]);
    expect(sent()[0].body.client.eventName).toBe("#404");
    expect(sent()[1].body.events[0]).toMatchObject({
      name: "#404",
      systemId: -102,
      source: "browser",
      visitId: null,
    });
  });

  it("forwards only opted-in element observations under current private policy", async () => {
    const markers = [{ key: "pricing_pro", group: "plans" }];
    const enabled = {
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        elementClick: { markers },
        elementImpression: {
          markers,
          threshold: 50,
          minVisibleMs: 1000,
          maxObserved: 100,
        },
      },
    };
    const click = {
      ...records()[1],
      name: "#element_click",
      properties: {
        elementKey: "pricing_pro",
        group: "plans",
        elementType: "button",
        method: "pointer",
      },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
    };
    const impression = {
      ...click,
      name: "#element_impression",
      properties: {
        elementKey: "pricing_pro",
        group: "plans",
        visibleRatio: 60,
        threshold: 50,
        minVisibleMs: 1000,
      },
      identity: { kind: "standalone" },
    };
    const send = async (rec: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([rec]), { headers }));
    expect((await send(click)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send(click, { dnt: "1" })).status).toBe(204);
    expect((await send(impression, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...click,
          properties: { ...click.properties, group: "wrong" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...click,
          context: { ...click.context, title: "private" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...impression,
          identity: { kind: "standalone", userId: "secret" },
        })
      ).status,
    ).toBe(204);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/account"] });
    expect((await send(click)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send(click)).status).toBe(204);
    expect((await send(impression)).status).toBe(204);
    expect(sent()[0].body.client.eventName).toBe("#element_click");
    expect(sent()[1].body.events[0]).toMatchObject({
      name: "#element_impression",
      systemId: -105,
      visitId: null,
    });
  });

  it("requires configured-path 404s to match the current site setting", async () => {
    const observation = {
      ...records()[1],
      name: "#404",
      context: { hostname: "example.com", pathname: "/404" },
      properties: { status: 404, detection: "configured_path" },
    };
    const settingsWithPaths = (configuredPaths: string[]) => ({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        notFound: { configuredPaths },
      },
    });
    const send = async () => submit(req(await batch([observation])));
    readSettings.mockResolvedValue(settingsWithPaths(["/missing"]));
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(settingsWithPaths(["/404"]));
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.client.eventName).toBe("#404");
  });

  it("drops withheld-path 404 observations when updated site rules need the original path", async () => {
    const observation = {
      ...records()[1],
      name: "#404",
      recordId: "hidden-path-observation",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: { status: 404, detection: "router" },
    } as Rec;
    const enabled = {
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, notFound: true },
    };
    const send = async () => submit(req(await batch([observation])));
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#404",
      systemId: -102,
      visitId: null,
    });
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

  it("does not reread a missing policy during the same batch", async () => {
    readSettings.mockRejectedValueOnce(new Error("unavailable"));
    const first = await submit(req(await batch()));
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    expect((await submit(req(await batch()))).status).toBe(204);
    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(6);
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
      else fetchMock.mockRejectedValue(new Error("down"));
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

  it("accepts only enabled, private, standalone PWA evidence", async () => {
    const row = {
      ...records()[1],
      name: "#pwa_install",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: { source: "app_confirmed" },
    };
    const send = async (r: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([r]), { headers }));
    expect((await send(row)).status).toBe(204);
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, pwa: true },
    });
    expect((await send(row, { dnt: "1" })).status).toBe(204);
    expect((await send(row, { "sec-gpc": "1" })).status).toBe(204);
    for (const forged of [
      { ...row, properties: { ...row.properties, url: "private" } },
      { ...row, identity: { kind: "standalone", userId: "private" } },
      { ...row, context: { ...row.context, pathname: "/private" } },
    ])
      await expectPublic(await send(forged), 422, "invalid_records");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(row)).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#pwa_install",
      systemId: -117,
      visitId: null,
    });
  });

  it("enforces print and network admission, schemas and private standalone context", async () => {
    const print = {
      ...records()[1],
      name: "#print",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: {
        action: "dialog_opened",
        method: "app",
        contentKey: "invoice",
      },
    };
    const network = {
      ...print,
      name: "#network_change",
      properties: {
        state: "online",
        previous: "offline",
        offlineDurationMs: 1234,
      },
    };
    const send = async (r: Rec, headers?: Record<string, string>) =>
      submit(req(await batch([r]), { headers }));
    expect((await send(print)).status).toBe(204);
    expect((await send(network)).status).toBe(204);
    readSettings.mockResolvedValue({
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        printTracking: { recordClose: false, contentKeys: ["invoice"] },
        networkConnectivity: { coarseHints: false, debounceMs: 1000 },
      },
    });
    expect((await send(print, { dnt: "1" })).status).toBe(204);
    expect((await send(network, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...print,
          properties: { ...print.properties, contentKey: "secret" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...print,
          properties: { ...print.properties, action: "dialog_closed" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...network,
          properties: { ...network.properties, saveData: true },
        })
      ).status,
    ).toBe(204);
    for (const forged of [
      { ...print, properties: { ...print.properties, success: true } },
      { ...network, properties: { ...network.properties, ssid: "private" } },
      {
        ...network,
        properties: {
          ...network.properties,
          state: "offline",
          previous: "online",
        },
      },
      { ...print, identity: { kind: "standalone", userId: "private" } },
      { ...network, context: { ...network.context, pathname: "/private" } },
    ])
      await expectPublic(await send(forged), 422, "invalid_records");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await send(print)).status).toBe(204);
    expect((await send(network)).status).toBe(204);
    expect(
      sent().flatMap((x) => x.body.events.map((e: Rec) => e.systemId)),
    ).toEqual([-125, -126]);
  });

  it("keeps file selection scoped to approved public keys and optional buckets without a private context", async () => {
    const entry = {
      ...records()[1],
      name: "#file_select",
      identity: { kind: "standalone" },
      context: {
        hostname: "example.com",
        pathname: "/__insightflare_path_withheld__",
      },
      properties: { inputKey: "attachment", count: 2, category: "document" },
    };
    const enabled = {
      ...settings,
      trackerFeatures: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        fileSelection: { rules: [{ key: "attachment" }] },
      },
    };
    const send = async (
      record: Rec = entry,
      headers?: Record<string, string>,
    ) => submit(req(await batch([record]), { headers }));
    expect((await send()).status).toBe(204);
    readSettings.mockResolvedValue(enabled);
    expect((await send(entry, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(entry, { dnt: "1" })).status).toBe(204);
    expect(
      (
        await send({
          ...entry,
          properties: { ...entry.properties, inputKey: "unapproved" },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await send({
          ...entry,
          properties: { ...entry.properties, sizeBucket: "under_100kb" },
        })
      ).status,
    ).toBe(204);
    readSettings.mockResolvedValue({ ...enabled, pathBlacklist: ["/private"] });
    expect((await send()).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    readSettings.mockResolvedValue(enabled);
    await expectPublic(
      await send({
        ...entry,
        context: { ...entry.context, title: "private title" },
      }),
      422,
      "invalid_records",
    );
    await expectPublic(
      await send({
        ...entry,
        properties: { ...entry.properties, filename: "private filename" },
      }),
      422,
      "invalid_records",
    );
    expect((await send()).status).toBe(204);
    expect(sent()[0].body.events[0]).toMatchObject({
      name: "#file_select",
      systemId: -127,
      source: "browser",
    });
  });
});

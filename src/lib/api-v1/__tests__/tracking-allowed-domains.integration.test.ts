import { beforeEach, describe, expect, it, vi } from "vitest";

import { handlePlannedResourceRoute } from "@/lib/api-v1/resources/handler";
import { parseBlockingRules } from "@/lib/blocking";
import { handleCollectRequest } from "@/lib/edge/collector/collect";
import { readSiteTrackingConfigDirect } from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const SITE_ID = "site-1";
const PRIMARY_DOMAIN = "example.test";

function makePrincipal() {
  return {
    keyId: "key-1",
    teamId: "team-1",
    prefix: "if_test",
    siteIds: [SITE_ID],
    scopes: ["site_config:read", "site_config:write"],
  } as never;
}

function makeEnv() {
  const kv = new Map<string, string>();
  const siteRow = {
    id: SITE_ID,
    teamId: "team-1",
    name: "Example",
    domain: PRIMARY_DOMAIN,
    projectType: "web",
    slug: null,
    publicEnabled: 0,
    publicSlug: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    siteVersion: 1,
  };
  const prepare = vi.fn(() => ({
    bind: vi.fn(() => ({
      first: vi.fn().mockResolvedValue(siteRow),
      all: vi.fn().mockResolvedValue({ results: [siteRow] }),
      run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
    })),
  }));
  const doFetch = vi
    .fn()
    .mockResolvedValue(new Response(null, { status: 204 }));
  const ingestDo = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn(() => ({ fetch: doFetch })),
  };
  const env = {
    DB: { prepare },
    SITE_SETTINGS_KV: {
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        kv.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        kv.delete(key);
      }),
    },
    INGEST_DO: ingestDo,
    REQUEST_ANALYTICS: {
      writeDataPoint: vi.fn(),
    },
    MAIN_SECRET: "integration-test-secret",
  } as unknown as Env;
  return { env, kv, ingestDo, doFetch };
}

async function patchTracking(env: Env, body: Record<string, unknown>) {
  const response = await handlePlannedResourceRoute({
    request: new Request(
      `https://app.test/api/v1/sites/${SITE_ID}/settings/tracking`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    env,
    principal: makePrincipal(),
    routeId: "settings.tracking.update",
    siteId: SITE_ID,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    data: { allowedDomains: string[]; trackQuery: boolean };
  };
}

async function getTracking(env: Env) {
  const response = await handlePlannedResourceRoute({
    request: new Request(
      `https://app.test/api/v1/sites/${SITE_ID}/settings/tracking`,
      { method: "GET" },
    ),
    env,
    principal: makePrincipal(),
    routeId: "settings.tracking.get",
    siteId: SITE_ID,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    data: { allowedDomains: string[]; trackQuery: boolean };
  };
}

async function sendCollectFromOrigin(
  env: Env,
  ingestDo: ReturnType<typeof makeEnv>["ingestDo"],
  origin: string,
) {
  ingestDo.idFromName.mockClear();
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    void promise;
  });
  const hostname = new URL(origin).hostname;
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": "203.0.113.10",
    "user-agent": CHROME_UA,
  });
  const request = new Request("https://collector.test/collect", {
    method: "POST",
    headers,
    body: JSON.stringify({
      siteId: SITE_ID,
      kind: "pageview",
      visitId: "visit-1",
      previousVisitId: "previous-visit-1",
      eventId: "event-1",
      pathname: "/pricing",
      hostname,
      timestamp: 1_800_000_000_000,
    }),
  });
  const getHeader = request.headers.get.bind(request.headers);
  vi.spyOn(request.headers, "get").mockImplementation((name) =>
    name.toLowerCase() === "origin" ? origin : getHeader(name),
  );

  const response = await handleCollectRequest(
    request,
    env,
    { waitUntil } as never,
    new URL(request.url),
  );
  expect(response.status).toBe(204);
  return {
    accepted:
      waitUntil.mock.calls.length === 1 &&
      ingestDo.idFromName.mock.calls.length === 1,
  };
}

describe("PATCH /api/v1/sites/{siteId}/settings/tracking allowedDomains -> collector end-to-end", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enforces additional-only allowlist (blocks primary and unrelated origins)", async () => {
    const { env, ingestDo } = makeEnv();

    const patched = await patchTracking(env, {
      allowedDomains: ["docs.example.test"],
    });
    expect(patched.data.allowedDomains).toEqual(["docs.example.test"]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "docs.example.test",
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual(["docs.example.test"]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      "-docs.example.test",
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("enforces primary-only allowlist without broadening to empty list", async () => {
    const { env, ingestDo } = makeEnv();

    const patched = await patchTracking(env, {
      allowedDomains: [PRIMARY_DOMAIN],
    });
    expect(patched.data.allowedDomains).toEqual([PRIMARY_DOMAIN]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      PRIMARY_DOMAIN,
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([PRIMARY_DOMAIN]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      `-${PRIMARY_DOMAIN}`,
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("allows primary and additional domains regardless of order and deduplicates entries", async () => {
    const { env, ingestDo } = makeEnv();

    const reordered = await patchTracking(env, {
      allowedDomains: [
        "docs.example.test",
        "DOCS.EXAMPLE.TEST",
        "https://Example.Test/",
        "example.test",
      ],
    });
    expect(reordered.data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      "-docs.example.test",
      `-${PRIMARY_DOMAIN}`,
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });

    // Partial PATCH omitting allowedDomains preserves the stored allowlist.
    const partial = await patchTracking(env, { trackQuery: false });
    expect(partial.data.trackQuery).toBe(false);
    expect(partial.data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("clears domain allowlist restriction when patched with an empty list", async () => {
    const { env, ingestDo } = makeEnv();

    await patchTracking(env, { allowedDomains: [PRIMARY_DOMAIN] });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });

    const cleared = await patchTracking(env, { allowedDomains: [] });
    expect(cleared.data.allowedDomains).toEqual([]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: true });
  });
});

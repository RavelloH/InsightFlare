import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import {
  type Browser,
  expect,
  type Page,
  type Request,
} from "@playwright/test";

import type { OverviewTabData } from "../../src/lib/dashboard-api/contract/types";
import { pluginPatch } from "../../src/test/plugins";
import { apiRequest } from "./api";
import { signIn } from "./browser";
import type { E2eContext } from "./flow-context";

export type Selection = Partial<Record<TrackerFeature, unknown>>;
export type WireEvent = {
  recordId: string;
  kind: string;
  name: string;
  context: { hostname: string; pathname: string };
  identity: { kind: string; visitId?: string };
  properties: Record<string, unknown>;
};

/** Everything a new site turns on that these tests do not need. */
const QUIET: Selection = {
  visitor: false,
  hints: false,
  vitals: false,
  click: false,
  form: false,
};

/** Runs with the real time, because browsers stamp their own records. */
export async function withRealTime(
  x: E2eContext,
  page: Page,
  run: (syncClock: () => Promise<void>) => Promise<void>,
) {
  const clock = await x.e2eControlRequest<{ nowMs: number }>(
    page,
    "GET",
    "clock",
  );
  const before = clock.payload?.data?.nowMs;
  if (before === undefined) throw new Error("Missing test clock");
  const set = async (nowMs: number) =>
    expect(
      (await x.e2eControlRequest(page, "POST", "clock/set", { nowMs })).status,
    ).toBe(200);
  const syncClock = () => set(Date.now());
  await syncClock();
  try {
    await run(syncClock);
  } finally {
    await set(before);
  }
}

/** A new owner with its sites, signed in. */
export async function createSites(
  x: E2eContext,
  page: Page,
  owner: string,
  names: string[],
) {
  const password = owner + "-fixture-only";
  await signIn(page, "admin", x.adminPassword);
  const user = await apiRequest<{ team: { id: string } }>(
    page,
    "POST",
    "/api/private/admin/users",
    {
      email: owner + "@example.test",
      name: owner,
      password,
      systemRole: "user",
      teamName: owner,
      teamSlug: owner,
      username: owner,
    },
  );
  expect(user.status).toBe(200);
  const teamId = user.payload.data!.team.id;
  const ids: string[] = [];
  for (const name of names) {
    const site = await apiRequest<{ id: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        teamId,
        name,
        domain: name + ".example.test",
        publicEnabled: false,
        publicSlug: name,
      },
    );
    expect(site.status).toBe(200);
    ids.push(site.payload.data!.id);
  }
  await signIn(page, owner, password);
  return { teamId, siteIds: ids };
}

export async function savePlugins(
  page: Page,
  siteId: string,
  hostname: string,
  plugins: Selection,
  config: Record<string, unknown> = {},
) {
  const saved = await apiRequest(
    page,
    "POST",
    "/api/private/admin/site-config",
    {
      siteId,
      config: {
        trackingStrength: "strong",
        domainWhitelist: [hostname],
        botProtectionEnabled: false,
        ...config,
        plugins: pluginPatch({ ...QUIET, ...plugins }),
      },
    },
  );
  expect(saved.status, JSON.stringify(saved.payload)).toBe(200);
}

/** Opens a page of the site with its real script and collector. Only the page
 * itself and `others`, by the start of their address, are made up. */
export async function openFixture(
  browser: Browser,
  options: {
    origin: string;
    path: string;
    html: string;
    others?: Record<string, string>;
  },
) {
  const { origin, path, html, others = {} } = options;
  const context = await browser.newContext({
    permissions: ["clipboard-read", "clipboard-write"],
    serviceWorkers: "block",
  });
  const events: WireEvent[] = [];
  const statuses: number[] = [];
  const errors: string[] = [];
  await context.route("**/*", async (route) => {
    const { href, pathname } = new URL(route.request().url());
    const other = Object.keys(others).find((start) => href.startsWith(start));
    const body =
      other !== undefined
        ? others[other]
        : href.startsWith(origin + path) &&
            pathname === new URL(origin + path).pathname
          ? html
          : undefined;
    if (body !== undefined)
      return route.fulfill({ contentType: "text/html", body });
    return href.startsWith(origin + "/") || href.startsWith("data:")
      ? route.continue()
      : route.abort("blockedbyclient");
  });
  const tab = await context.newPage();
  tab.on("pageerror", (error) => errors.push(error.message));
  const submits = (request: Request) =>
    request.url() === origin + "/submit" && request.method() === "POST";
  // Answers can arrive in another order.
  tab.on("request", (request) => {
    if (!submits(request)) return;
    const { records } = request.postDataJSON() as { records: WireEvent[] };
    events.push(...records.filter((record) => record.kind === "event"));
  });
  tab.on("response", (response) => {
    if (submits(response.request())) statuses.push(response.status());
  });
  const script = tab.waitForResponse((response) =>
    response.url().startsWith(origin + "/script.js?"),
  );
  await tab.goto(origin + path);
  const loaded = await script;
  expect(loaded.status()).toBe(200);
  return {
    tab,
    context,
    events,
    script: await loaded.text(),
    features: (
      loaded.headers()["x-insightflare-sdk"]?.split("features=")[1] ?? ""
    ).split(","),
    /** Nothing went wrong, on the page or in the collector. */
    expectHealthy() {
      expect(errors).toEqual([]);
      expect(statuses.filter((status) => status !== 204)).toEqual([]);
    },
  };
}

/** Events of the site by name, as its reports show them. */
export async function reportedEvents(
  x: E2eContext,
  page: Page,
  siteId: string,
): Promise<Record<string, number>> {
  await x.flushSite(page, siteId);
  const now = Date.now();
  const response = await page.request.get(
    "/api/private/events-compare-name?" +
      new URLSearchParams({
        siteId,
        from: String(now - 600_000),
        to: String(now + 600_000),
        timeZone: "UTC",
        limit: "100",
        sort: "views",
        direction: "desc",
        strictFilters: "1",
        compare: "previous",
      }),
  );
  expect(response.status()).toBe(200);
  const { data } = (await response.json()) as OverviewTabData;
  return Object.fromEntries(
    data.items.map(({ eventKey, views }) => [
      String(eventKey).replace(/^(?:system|custom):/, ""),
      views,
    ]),
  );
}

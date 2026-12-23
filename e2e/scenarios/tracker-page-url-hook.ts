import type { InsightFlareV7Client } from "@insightflare/sdk-browser/client";
import { expect, test } from "@playwright/test";

import type { EventRecordDetailData } from "../../src/lib/dashboard-api/contract/types/events";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const privatePath = "/fixture-url-hook-raw-private";
const legacyPath = "/fixture-url-hook-legacy";
const safePath = "/masked/:section";
const legacyAlias = "/legacy-alias";
const exactEvent = "url_hook_fixture";
const privateNeedle = "privateCanaryNeverCollect";

function fixture(siteId: string, legacy: boolean) {
  const setup = legacy
    ? `window.insightflareOptions={transformPathname(){ return "${legacyAlias}"; }};`
    : `window.urlHookInputs=[];window.insightflareOptions={
          transformPathname(){throw Error("legacy must not run with transformUrl")},
          transformUrl(url,context){
            window.urlHookInputs.push([url.href,context.type]);
            url.pathname="${safePath}";
            url.search="?reinsert=${privateNeedle}";
            url.hash="#reinsert-${privateNeedle}";
            return url;
          }
        };`;
  return `<!doctype html><meta charset="utf-8"><title>URL hook fixture</title>
    <script>${setup}</script><script src="/script.js?siteId=${encodeURIComponent(siteId)}"></script>`;
}

type SiteProfile = { label: string; enabled: boolean; blocker?: string };
type Wire = {
  kind: string;
  name?: string;
  recordId: string;
  context: { pathname: string; query?: string; hash?: string };
};

export function registerTrackerPageUrlHook(x: E2eContext) {
  test("explicit page URL hook is cleaned, persists rewrites, and respects rule veto", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(105_000);
    if (!baseURL) throw Error("local E2E URL required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("not local");
    const oldClock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const before = oldClock.payload?.data?.nowMs;
    if (before === undefined) throw Error("missing fixture clock");
    const clock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const now = Date.now();
    const username = "page-url-hook-owner";
    const password = "fixture-url-hook-only";
    try {
      expect((await clock(now)).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const user = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: username + "@example.test",
          name: username,
          password,
          systemRole: "user",
          teamName: username,
          teamSlug: username,
          username,
        },
      );
      expect(user.status).toBe(200);
      const teamId = user.payload.data!.team.id;
      const profiles: SiteProfile[] = [
        { label: "enabled", enabled: true },
        { label: "vetoed", enabled: true, blocker: privatePath },
        { label: "off", enabled: false },
      ];
      const ids = new Map<string, string>();
      for (const profile of profiles) {
        const name = "url-hook-" + profile.label;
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
        ids.set(profile.label, site.payload.data!.id);
      }
      await signIn(page, username, password);

      for (const profile of profiles) {
        const siteId = ids.get(profile.label)!;
        const save = await apiRequest(
          page,
          "POST",
          "/api/private/admin/site-config",
          {
            siteId,
            config: {
              trackingStrength: "strong",
              domainWhitelist: [hostname],
              botProtectionEnabled: false,
              trackQueryParams: false,
              trackHash: false,
              pageUrlHookEnabled: profile.enabled,
              pathBlacklist: profile.blocker ? [profile.blocker] : [],
              autoTrackOutboundLinks: false,
              performanceSampleRate: 0,
              trackerFeatures: {
                visitor: false,
                hints: false,
                pageview: false,
                spa: false,
                lifecycle: false,
                click: false,
                form: false,
                debug: false,
                deferred: false,
                queue: false,
              },
            },
          },
        );
        expect(save.status).toBe(200);

        const realScript = await page.request.get(
          "/script.js?siteId=" + encodeURIComponent(siteId),
        );
        expect(realScript.status()).toBe(200);
        const body = await realScript.text();
        if (profile.label === "enabled") expect(body).toContain("5500");
        else expect(body).not.toContain("5500");
        expect(body).toContain("transformUrl");
      }

      const checkSite = async (
        siteId: string,
        kind: "enabled" | "denied" | "legacy",
      ) => {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          const tab = await context.newPage();
          const rows: { referrer?: string; records: Wire[] }[] = [];
          const status: number[] = [];
          const errors: string[] = [];
          tab.on("pageerror", (error) => errors.push(error.message));
          tab.on("response", (res) => {
            const url = new URL(res.url());
            if (url.origin === origin && url.pathname === "/submit")
              status.push(res.status());
          });
          await context.route("**/*", async (route) => {
            const request = route.request(),
              u = new URL(request.url());
            if (u.origin !== origin) return route.abort();
            if (u.pathname === privatePath || u.pathname === legacyPath)
              return route.fulfill({
                contentType: "text/html",
                body: fixture(siteId, kind === "legacy"),
              });
            if (u.pathname === "/submit") {
              const payload = request.postDataJSON() as {
                siteId: string;
                records: Wire[];
              };
              expect(payload.siteId).toBe(siteId);
              rows.push({
                referrer: (await request.allHeaders()).referer,
                records: payload.records,
              });
            }
            return route.continue();
          });
          const href =
            origin +
            (kind === "legacy"
              ? legacyPath
              : privatePath +
                "?fixture=" +
                privateNeedle +
                "#" +
                privateNeedle);
          await tab.goto(href);
          const result = await tab.evaluate((event) => {
            const sdk = Reflect.get(
              window,
              "insightflare",
            ) as InsightFlareV7Client;
            sdk.page();
            const admitted = sdk.track(event);
            const inputs = Reflect.get(window, "urlHookInputs") as
              [string, string][] | undefined;
            return { admitted, inputs };
          }, exactEvent);
          await expect(tab).toHaveURL(href);
          if (kind === "denied") {
            expect(result).toEqual({ admitted: false, inputs: [] });
            expect(rows).toHaveLength(0);
            expect(status).toHaveLength(0);
            expect(errors).toEqual([]);
            return null;
          }
          expect(result.admitted).toBe(true);
          await expect.poll(() => status.length).toBe(2); // Pageview + Visit-bound event.
          expect(status).toEqual([204, 204]);
          expect(errors).toEqual([]);
          const records = rows.flatMap((row) => row.records);
          const event = records.find(
            (r) => r.kind === "event" && r.name === exactEvent,
          );
          expect(event).toBeDefined();
          expect(records.map((record) => record.context.pathname)).toEqual([
            kind === "legacy" ? legacyAlias : safePath,
            kind === "legacy" ? legacyAlias : safePath,
          ]);
          if (kind === "enabled") {
            expect(result.inputs).toEqual([[origin + privatePath, "page"]]);
            expect(rows.every((row) => row.referrer === undefined)).toBe(true);
            expect(JSON.stringify(records)).not.toMatch(
              new RegExp(privateNeedle + "|" + privatePath),
            );
          }
          return event!.recordId;
        } finally {
          await context.close();
        }
      };
      const enabledId = ids.get("enabled")!,
        vetoedId = ids.get("vetoed")!,
        offId = ids.get("off")!;
      const enabledEvent = await checkSite(enabledId, "enabled");
      await checkSite(vetoedId, "denied");
      await checkSite(offId, "denied");
      // The disabled script still accepts the old API when the page doesn't set transformUrl.
      const legacyEvent = await checkSite(offId, "legacy");

      const windowParams = {
        from: String(now - 300_000),
        to: String(now + 300_000),
        timeZone: "UTC",
      };
      for (const [siteId, eventId, alias] of [
        [enabledId, enabledEvent!, safePath],
        [offId, legacyEvent!, legacyAlias],
      ]) {
        await expect
          .poll(
            async () => {
              await x.flushSite(page, siteId);
              const q = new URLSearchParams({
                siteId,
                eventId,
                ...windowParams,
              });
              const response = await apiRequest<EventRecordDetailData["data"]>(
                page,
                "GET",
                "/api/private/event-record-detail?" + q,
              );
              if (response.status === 404) return undefined;
              expect(response.status).toBe(200);
              const context = response.payload.data?.context;
              if (alias === safePath && context)
                expect(JSON.stringify(context)).not.toMatch(
                  new RegExp(privateNeedle + "|" + privatePath),
                );
              return context?.pathname;
            },
            { message: "exact persisted event " + eventId },
          )
          .toBe(alias);
      }

      const q = new URLSearchParams({
        siteId: vetoedId,
        eventKey: "custom:" + exactEvent,
        interval: "day",
        ...windowParams,
      });
      const absent = await apiRequest<{ summary: { events: number } }>(
        page,
        "GET",
        "/api/private/event-type-detail?" + q,
      );
      expect(absent.status).toBe(200);
      expect((absent.payload.data ?? absent.payload).summary?.events).toBe(0);
    } finally {
      expect((await clock(before)).status).toBe(200);
    }
  });
}

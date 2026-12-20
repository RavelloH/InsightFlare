import { expect, test } from "@playwright/test";

import type { EventTypeDetailData } from "../../src/lib/dashboard-api/contract/types/events";
import { SUPPLEMENTAL_EVENT_REPORTS } from "../../src/lib/edge/analytics/contract/supplemental-event-report";
import type { InsightFlareV7Client } from "../../src/tracker/client";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const entry = "/e2e-supplemental-entry";
const next = "/e2e-supplemental-next";
const canary = "fixtureSecretHashSection";
const names = [
  SUPPLEMENTAL_EVENT_REPORTS.anchorNavigation.name,
  SUPPLEMENTAL_EVENT_REPORTS.uiInteraction.name,
  SUPPLEMENTAL_EVENT_REPORTS.engagement.name,
] as const;
const choices = {
  anchorNavigation: {
    markers: [{ key: "configuration" }],
    allowApp: false,
    maxPerMinute: 8,
  },
  uiInteraction: {
    components: [
      {
        key: "faq",
        type: "accordion",
        actions: ["expand"],
        options: ["billing"],
        maxPerMinute: 8,
      },
    ],
  },
  engagement: {
    idleTimeoutMs: 5000,
    initialActivity: "require_activity",
    signals: ["pointer"],
    maxSegmentsPerView: 4,
    minSegmentMs: 100,
  },
};
type Fact = {
  kind: string;
  name?: string;
  visitId?: string;
  identity?: { kind: string; visitId?: string };
  context: {
    hostname: string;
    pathname: string;
    query?: string;
    hash?: string;
  };
  properties?: Record<string, unknown>;
};
function html(siteId: string) {
  return (
    '<!doctype html><meta charset="utf-8"><script src="/script.js?siteId=' +
    encodeURIComponent(siteId) +
    '"></script><a id="section" href="#' +
    canary +
    '" data-insightflare-anchor="configuration">Configuration</a><button id="toggle">Expand billing FAQ</button><div id="' +
    canary +
    '">Private fixture section</div><script>' +
    'document.querySelector("#toggle").addEventListener("click",()=>{const sdk=window.insightflare; const done=sdk?.beginUiInteraction?.("faq", false); document.querySelector("#toggle").setAttribute("aria-expanded","true"); window.invalidSelection=done?.("expand",true,"fixturePrivateValue"); const confirmed=sdk?.beginUiInteraction?.("faq",false); window.confirmedState=confirmed?.("expand",true,"billing");});' +
    "</script>"
  );
}

export function registerTrackerExpansionSupplemental(x: E2eContext) {
  test("optional supplemental browser facts and reports reach D1 independently", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(125_000);
    if (!baseURL) throw Error("local test URL is required");
    const { origin, hostname } = new URL(baseURL);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname))
      throw Error("not a local test site");
    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const previous = clock.payload?.data?.nowMs;
    if (previous === undefined) throw Error("fixture clock unavailable");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const username = "supplemental-owner",
      password = "fixture-supplemental-auth";
    try {
      expect((await setClock(Date.now())).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const user = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          username,
          email: username + "@example.test",
          name: username,
          password,
          systemRole: "user",
          teamName: username,
          teamSlug: username,
        },
      );
      expect(user.status).toBe(200);
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: user.payload.data!.team.id,
          name: "supplemental",
          domain: "supplemental.example.test",
          publicEnabled: false,
          publicSlug: "supplemental",
        },
      );
      expect(site.status).toBe(200);
      const siteId = site.payload.data!.id;
      await signIn(page, username, password);
      const save = (enabled: boolean) =>
        apiRequest(page, "POST", "/api/private/admin/site-config", {
          siteId,
          config: {
            trackingStrength: "strong",
            domainWhitelist: [hostname],
            botProtectionEnabled: false,
            autoTrackOutboundLinks: false,
            trackHash: false,
            trackQueryParams: false,
            performanceSampleRate: 0,
            trackerFeatures: {
              visitor: false,
              hints: false,
              pageview: true,
              spa: true,
              lifecycle: false,
              click: false,
              form: false,
              debug: false,
              deferred: false,
              queue: false,
              ...(enabled
                ? choices
                : Object.fromEntries(
                    Object.keys(choices).map((key) => [key, false]),
                  )),
            },
          },
        });
      const run = async (enabled: boolean) => {
        expect((await save(enabled)).status).toBe(200);
        const context = await browser.newContext(),
          tab = await context.newPage();
        const posts: { fact: Fact; referer?: string }[] = [];
        const responses: number[] = [];
        try {
          await context.route(origin + entry, (route) =>
            route.fulfill({
              contentType: "text/html; charset=utf-8",
              body: html(siteId),
            }),
          );
          tab.on("response", (response) => {
            if (
              response.request().method() === "POST" &&
              new URL(response.url()).pathname === "/submit"
            )
              responses.push(response.status());
          });
          tab.on("request", (request) => {
            if (
              request.method() !== "POST" ||
              new URL(request.url()).pathname !== "/submit"
            )
              return;
            const body = request.postDataJSON() as { records: Fact[] };
            for (const fact of body.records)
              posts.push({ fact, referer: request.headers().referer });
          });
          await tab.goto(origin + entry);
          const publicHooks = await tab.evaluate(() => {
            const sdk = Reflect.get(
              window,
              "insightflare",
            ) as InsightFlareV7Client;
            return [
              typeof sdk?.reportAnchorNavigation,
              typeof sdk?.beginUiInteraction,
            ];
          });
          expect(publicHooks).toEqual(
            enabled ? ["function", "function"] : ["undefined", "undefined"],
          );
          // A real initial Visit is opened by existing Pageview, not by Engagement.
          await expect
            .poll(() => posts.filter((p) => p.fact.kind === "pageview"))
            .toHaveLength(1);
          const initial = posts.find((p) => p.fact.kind === "pageview")!.fact
            .visitId;
          expect(initial).toBeTruthy();
          await tab.locator("#section").click();
          await expect.poll(() => new URL(tab.url()).hash).toBe("#" + canary);
          await tab.locator("#toggle").click();
          if (enabled) {
            expect(
              await tab.evaluate(() => [
                Reflect.get(window, "invalidSelection"),
                Reflect.get(window, "confirmedState"),
              ]),
            ).toEqual([false, true]);
          }
          await tab.waitForTimeout(180); // visible time must exceed the site's 100 ms minimum
          await tab.evaluate((path) => history.pushState({}, "", path), next);
          await expect
            .poll(() => posts.filter((p) => p.fact.kind === "pageview"))
            .toHaveLength(2);
          const optional = () =>
            posts.filter((p) => names.some((name) => p.fact.name === name));
          if (!enabled) {
            await expect.poll(() => responses.length).toBeGreaterThanOrEqual(2);
            expect(responses.every((x) => x === 204)).toBe(true);
            expect(optional()).toHaveLength(0);
            return;
          }
          await expect.poll(() => optional().length).toBe(3);
          const row = (name: string) =>
            optional().find((p) => p.fact.name === name)!;
          expect(row("#anchor_navigation").fact).toMatchObject({
            identity: { kind: "standalone" },
            properties: {
              anchorKey: "configuration",
              method: "link",
              action: "navigate",
            },
          });
          expect(row("#ui_interaction").fact).toMatchObject({
            identity: { kind: "standalone" },
            properties: {
              componentKey: "faq",
              componentType: "accordion",
              action: "expand",
              optionKey: "billing",
              method: "app",
            },
          });
          const engagement = row("#engagement").fact;
          expect(engagement).toMatchObject({
            identity: { kind: "visit", visitId: initial },
            properties: { endReason: "route", method: "activity_timeout" },
          });
          const visible = Number(engagement.properties?.visibleMs),
            active = Number(engagement.properties?.activeMs);
          expect(visible).toBeGreaterThanOrEqual(100);
          expect(active).toBeGreaterThan(0);
          expect(active).toBeLessThanOrEqual(visible);
          for (const { fact, referer } of optional()) {
            expect(referer).toBeUndefined();
            expect(fact.context).toEqual({
              hostname,
              pathname: "/__insightflare_path_withheld__",
            });
          }
          await expect.poll(() => responses.length).toBeGreaterThanOrEqual(5);
          expect(responses.every((x) => x === 204)).toBe(true);
          expect(JSON.stringify(optional())).not.toMatch(
            /fixtureSecretHashSection|fixturePrivateValue|e2e-supplemental-(entry|next)/,
          );
        } finally {
          await context.close();
        }
      };
      await run(false);
      const readReport = (eventName: string) =>
        apiRequest<EventTypeDetailData>(
          page,
          "GET",
          "/api/private/event-type-detail?" +
            new URLSearchParams({
              siteId,
              eventKey: "system:" + eventName,
              from: String(Date.now() - 600000),
              to: String(Date.now() + 600000),
              timeZone: "UTC",
            }),
          undefined,
          "no-store",
        );
      await x.flushSite(page, siteId);
      for (const name of names) {
        const before = await readReport(name);
        expect(before.status).toBe(200);
        expect(before.payload.summary?.events).toBe(0);
      }
      await run(true);
      // Each private aggregate scans persisted browser records of the exact
      // negative ID, not just a display name. Its count proves the D1 write.
      for (const [kind, def] of Object.entries(SUPPLEMENTAL_EVENT_REPORTS)) {
        await expect
          .poll(
            async () => {
              await x.flushSite(page, siteId);
              const result = await readReport(def.name);
              expect(result.status).toBe(200);
              const report = result.payload.supplementalReport;
              if (!report || report.kind !== kind) return undefined;
              switch (report.kind) {
                case "anchorNavigation":
                  return {
                    count: report.navigations,
                    key: report.anchors[0]?.value,
                  };
                case "uiInteraction":
                  return {
                    count: report.changes,
                    key: report.options[0]?.value,
                  };
                case "engagement":
                  return {
                    count: report.validSegments,
                    key: report.endReasons[0]?.value,
                  };
              }
            },
            {
              message: "Persisted browser fact with exact system id " + def.id,
            },
          )
          .toEqual({
            count: 1,
            key:
              kind === "anchorNavigation"
                ? "configuration"
                : kind === "uiInteraction"
                  ? "billing"
                  : "route",
          });
      }
      const resultsPage =
        origin + "/en/app/" + username + "/supplemental/events";
      for (const [kind, label] of [
        ["engagement", "Estimated engagement"],
        ["anchorNavigation", "Anchor navigation"],
        ["uiInteraction", "UI state changes"],
      ]) {
        await page.goto(resultsPage);
        await page.getByRole("link", { name: label, exact: true }).click();
        await expect(
          page.locator('[data-supplemental-report="' + kind + '"]'),
        ).toBeVisible();
      }
    } finally {
      expect((await setClock(previous)).status).toBe(200);
    }
  });
}

export { choices as supplementalSizeFixture };

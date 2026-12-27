import { expect, test } from "@playwright/test";
import type { z } from "zod";

import type { createCanvasDashboardInputSchema } from "../../src/lib/custom-dashboards/contract/resource-v2";
import type { OverviewTabData } from "../../src/lib/dashboard-api/contract/types";
import { pluginPatch } from "../../src/test/plugins";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const fixturePath = "/e2e-canvas-observation";
const canary = "canvasPrivateQueryCanary";
const control = "canvas_fixture_control";
const label = "Canvas SDK event counts";
const cardId = "canvas-sdk-event-count";

function fixture(siteId: string) {
  return (
    '<!doctype html><meta charset="utf-8">' +
    '<button type="button">Record the test view</button>' +
    '<script src="/script.js?siteId=' +
    encodeURIComponent(siteId) +
    '"></script>' +
    '<script>document.querySelector("button").addEventListener("click",()=>{' +
    "const sdk=window.insightflare;" +
    "document.documentElement.dataset.routerReported=String(sdk.reportNotFound?.() === true);" +
    'sdk.track("' +
    control +
    '");sdk.track("' +
    control +
    '");' +
    "});</script>"
  );
}

export function registerTrackerCanvasObservation(x: E2eContext) {
  test("browser system observation renders in Analytics Canvas event ranking", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    if (!baseURL) throw Error("The local fixture URL is required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("Canvas fixture requires an isolated loopback Worker");

    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(clock.status).toBe(200);
    const previous = clock.payload?.data?.nowMs;
    if (previous === undefined) throw Error("No fixture clock");
    const now = Date.now(),
      from = now - 60_000,
      to = now + 300_000;
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    try {
      expect((await setClock(now)).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const username = "canvas-sdk-observation",
        password = "canvas-sdk-fixture-only",
        siteName = "canvas-observation-site";
      const owner = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          username,
          password,
          name: username,
          email: username + "@example.test",
          teamName: username,
          teamSlug: username,
          systemRole: "user",
        },
      );
      expect(owner.status).toBe(200);
      const teamId = owner.payload.data!.team.id;
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId,
          name: siteName,
          domain: siteName + ".example.test",
          publicEnabled: false,
          publicSlug: siteName,
        },
      );
      expect(site.status).toBe(200);
      const siteId = site.payload.data!.id;
      await signIn(page, username, password);
      const config = await apiRequest(
        page,
        "POST",
        "/api/private/admin/site-config",
        {
          siteId,
          config: {
            trackingStrength: "strong",
            domainWhitelist: [hostname],
            trackQueryParams: false,
            botProtectionEnabled: false,
            plugins: pluginPatch({
              outbound: false,
              vitals: false,
              notFound: true,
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
            }),
          },
        },
      );
      expect(config.status).toBe(200);

      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        // Only the HTML application fixture is synthetic: use the live local
        // script.js, real browser transport, /submit, DO/WAL and D1.
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== origin) return route.abort("blockedbyclient");
          if (url.pathname === fixturePath)
            return route.fulfill({
              contentType: "text/html",
              body: fixture(siteId),
            });
          await route.continue();
        });
        const tab = await context.newPage();
        const script = tab.waitForResponse(
          (r) => new URL(r.url()).pathname === "/script.js",
        );
        const submitted: Array<{
          name: string;
          context?: unknown;
          status: number;
        }> = [];
        tab.on("response", (r) => {
          const request = r.request();
          if (r.url() !== origin + "/submit" || request.method() !== "POST")
            return;
          const body = request.postDataJSON() as {
            records: Array<{ name: string; context?: unknown }>;
          };
          submitted.push(
            ...body.records.map((record) => ({
              ...record,
              status: r.status(),
            })),
          );
        });
        await tab.goto(origin + fixturePath + "?private=" + canary);
        expect((await script).status()).toBe(200);
        await tab
          .getByRole("button", { name: "Record the test view", exact: true })
          .click();
        await expect(tab.locator("html")).toHaveAttribute(
          "data-router-reported",
          "true",
        );
        await expect
          .poll(() => submitted.map((row) => row.name).sort())
          .toEqual(["#404", control, control]);
        expect(submitted.every((row) => row.status === 204)).toBe(true);
        expect(submitted.find((row) => row.name === "#404")).toMatchObject({
          context: { hostname, pathname: fixturePath },
        });
        expect(
          JSON.stringify(submitted.find((row) => row.name === "#404")),
        ).not.toContain(canary);
      } finally {
        await context.close();
      }

      const dashboard: z.input<typeof createCanvasDashboardInputSchema> = {
        teamId,
        name: "Canvas SDK system-event fixture",
        visibility: "private",
        config: {
          version: 2,
          defaults: { range: { preset: "30m" } },
          cards: [
            {
              id: cardId,
              title: label,
              queries: [
                {
                  id: "events",
                  kind: "fixed",
                  definitionId: "event.count",
                  shape: "category-series",
                  semanticParams: { dimension: "event.name" },
                  source: { type: "site", siteId },
                  context: {
                    filterMode: "independent",
                    range: { preset: "custom", from, to },
                  },
                },
              ],
              transforms: [],
              visualization: {
                mode: "preset",
                presetId: "table",
                presetVersion: 1,
                bindings: {
                  dimensions: [{ datasetId: "events", fieldId: "category" }],
                  measures: [{ datasetId: "events", fieldId: "value" }],
                },
                options: {},
                overrides: [],
              },
            },
          ],
          layout: { baseColumns: 6, items: [{ cardId, size: "bigCube" }] },
        },
      };
      const created = await apiRequest<{ dashboard: { id: string } }>(
        page,
        "POST",
        "/api/private/dashboards",
        dashboard,
      );
      expect(created.status, JSON.stringify(created.payload)).toBe(201);
      const dashboardId = created.payload.dashboard!.id;

      // This is exactly the raw data reader used by the Canvas category
      // binding (browser or SSR handoff), not a generic Explore assertion.
      const rawPath =
        "/api/private/events-compare-name?" +
        new URLSearchParams({
          siteId,
          from: String(from),
          to: String(to),
          timeZone: "UTC",
          limit: "20",
          sort: "views",
          direction: "desc",
          strictFilters: "1",
          compare: "previous",
        });
      await expect
        .poll(async () => {
          await x.flushSite(page, siteId);
          const raw = await page.request.get(rawPath);
          expect(raw.status()).toBe(200);
          const body = (await raw.json()) as OverviewTabData;
          expect(body.ok).toBe(true);
          return body.data.items.map(({ eventKey, kind, views }) => ({
            eventKey,
            kind,
            views,
          }));
        })
        .toEqual([
          { eventKey: "custom:" + control, kind: "custom", views: 2 },
          { eventKey: "system:#404", kind: "observation", views: 1 },
        ]);

      await page.goto(
        origin +
          "/en/app/" +
          username +
          "/dashboards/" +
          encodeURIComponent(dashboardId),
        { waitUntil: "domcontentloaded" },
      );
      const card = page.locator('[data-card-id="' + cardId + '"]');
      await expect(card.getByText(label, { exact: true })).toBeVisible({
        timeout: 25000,
      });
      const row = (text: string) =>
        card
          .getByRole("row")
          .filter({ has: page.getByText(text, { exact: true }) });
      await expect(
        row("#404 (observation)").getByText("1", { exact: true }),
      ).toBeVisible({ timeout: 25000 });
      await expect(row(control).getByText("2", { exact: true })).toBeVisible();
      await expect(card.getByText("system:#404", { exact: true })).toHaveCount(
        0,
      );
    } finally {
      expect((await setClock(previous)).status).toBe(200);
    }
  });
}

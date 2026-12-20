import { brotliCompressSync, gzipSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import { TRACKER_FEATURES } from "../../src/tracker/next/config";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

export function registerSitePluginLifecycle(x: E2eContext) {
  test("site plugins persist, isolate collection, and preserve historical outbound", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const oldClock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(oldClock.status).toBe(200);
    const previousNow = oldClock.payload?.data?.nowMs;
    if (previousNow === undefined) throw new Error("Missing test clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    try {
      expect((await setClock(Date.now())).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const password = "site-plugin-e2e-local-only";
      async function createAccount(username: string, names: string[]) {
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
        return Promise.all(
          names.map(async (name) => {
            const result = await apiRequest<{ id: string }>(
              page,
              "POST",
              "/api/private/admin/sites",
              {
                teamId: user.payload.data!.team.id,
                name,
                domain: name + ".example.test",
                publicEnabled: false,
                publicSlug: name,
              },
            );
            expect(result.status).toBe(200);
            return result.payload.data!.id;
          }),
        );
      }
      const [siteA, siteB] = await createAccount("plugin-e2e-owner", [
        "plugin-e2e-a",
        "plugin-e2e-b",
      ]);
      await createAccount("plugin-e2e-outsider", []);
      const endpoint = "/api/private/admin/site-config";
      const seed = {
        trackingStrength: "strong",
        domainWhitelist: ["127.0.0.1"],
        botProtectionEnabled: false,
        autoTrackOutboundLinks: true,
      };
      await signIn(page, "plugin-e2e-owner", password);
      const origin = new URL(page.url()).origin;
      for (const siteId of [siteA, siteB]) {
        expect(
          (await apiRequest(page, "POST", endpoint, { siteId, config: seed }))
            .status,
        ).toBe(200);
      }

      async function clickLink(siteId: string, enabled: boolean) {
        const context = await browser.newContext();
        try {
          const tab = await context.newPage();
          const script = tab.waitForResponse((r) =>
            r.url().startsWith(origin + "/script.js?"),
          );
          await tab.goto(
            x.testSiteURL + "/?siteId=" + encodeURIComponent(siteId),
          );
          const loaded = await script;
          expect(await loaded.headerValue("x-insightflare-sdk")).toMatch(
            /^7(?:;|$)/,
          );
          const scriptBody = await loaded.text();
          const config = JSON.parse(
            scriptBody.slice(scriptBody.lastIndexOf("})(") + 3, -3),
          );
          if (enabled) {
            expect(config).not.toHaveProperty("queue");
            expect(config).not.toHaveProperty("deferred");
            expect(scriptBody).toContain("#outbound_click");
          } else {
            expect(config).toMatchObject({
              queue: { wait: 240 },
              deferred: { ttl: 90_000 },
            });
            expect(scriptBody).not.toContain("#outbound_click");
          }
          await tab.waitForFunction(() => {
            return (
              typeof Reflect.get(window, "insightflare")?.track === "function"
            );
          });
          const bodies: string[] = [];
          tab.on("request", (request) => {
            if (
              request.url() === origin + "/submit" &&
              request.method() === "POST"
            )
              bodies.push(request.postData() ?? "");
          });
          await tab.evaluate(() => {
            const a = document.createElement("a");
            a.href = "https://outbound.example.test/fixture";
            a.id = "plugin-e2e-link";
            a.textContent = "Outbound test link";
            a.target = "_blank";
            a.addEventListener("click", (event) => event.preventDefault());
            document.body.appendChild(a);
          });
          const sent = enabled
            ? tab.waitForResponse(
                (r) =>
                  r.url() === origin + "/submit" &&
                  (r.request().postData() ?? "").includes("#outbound_click"),
              )
            : null;
          await tab.locator("#plugin-e2e-link").click();
          if (sent) expect((await sent).status()).toBe(204);
          else {
            // A separate manual event is the positive transport control.
            const control = tab.waitForResponse(
              (r) =>
                r.url() === origin + "/submit" &&
                (r.request().postData() ?? "").includes("plugin_qa_control"),
            );
            await tab.evaluate(() =>
              Reflect.get(window, "insightflare").track(
                "plugin_qa_control",
                {},
              ),
            );
            expect((await control).status()).toBe(204);
            expect(bodies.join("\n")).not.toContain("#outbound_click");
          }
        } finally {
          await context.close();
        }
      }

      async function read(siteId: string, key: string) {
        await x.flushSite(page, siteId);
        const response = await page.request.post(
          "/api/private/explore?siteId=" + encodeURIComponent(siteId),
          {
            headers: { origin },
            data: {
              timeRange: {
                kind: "absolute",
                from: new Date(Date.now() - 600_000).toISOString(),
                to: new Date(Date.now() + 600_000).toISOString(),
                timeZone: "UTC",
              },
              source: "event",
              eventTargets: [key],
              dimensions: [
                { id: "source", field: { kind: "event", field: "source" } },
              ],
              measures: [{ id: "count", operation: "count", entity: "event" }],
            },
          },
        );
        expect(response.status(), await response.text()).toBe(200);
        return (await response.json()).data.rows;
      }

      const legacyStatuses = await page.evaluate(async (siteId) => {
        const fresh = await fetch(
          "/script.js?siteId=" + encodeURIComponent(siteId) + "&if_refresh=1",
        );
        const collectToken = fresh.headers.get("x-insightflare-collect-token");
        if (!collectToken) throw new Error("Missing collector token");
        const visitId = crypto.randomUUID();
        const common = {
          collectToken,
          siteId,
          visitId,
          timestamp: Date.now(),
          hostname: "127.0.0.1",
          pathname: "/legacy-outbound",
        };
        const send = (payload: unknown) =>
          fetch("/collect", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).then((response) => response.status);
        const pageview = await send({ ...common, kind: "pageview" });
        const event = {
          ...common,
          kind: "custom_event",
          eventId: crypto.randomUUID(),
          eventName: "outbound_click",
          eventData: {
            domain: "legacy.example.test",
            url: "https://legacy.example.test/path",
          },
        };
        return [pageview, await send(event), await send(event)];
      }, siteA);
      expect(legacyStatuses).toEqual([204, 204, 204]);
      await expect
        .poll(() => read(siteA, "custom:outbound_click"))
        .toEqual([expect.objectContaining({ measures: { count: 1 } })]);
      expect(await read(siteA, "system:#outbound_click")).toEqual([]);

      await clickLink(siteA, true);
      await expect
        .poll(() => read(siteA, "system:#outbound_click"))
        .toEqual([expect.objectContaining({ measures: { count: 1 } })]);
      await signIn(page, "plugin-e2e-outsider", password);
      expect([403, 404]).toContain(
        (
          await apiRequest(page, "POST", endpoint, {
            siteId: siteB,
            config: { autoTrackOutboundLinks: false },
          })
        ).status,
      );
      await signIn(page, "plugin-e2e-owner", password);

      // Use the same site and route before and after enabling the optional
      // 404 fragment so the script delta is measured on real Worker responses.
      async function browser404(enabled: boolean, status: 200 | 404 = 200) {
        const context = await browser.newContext();
        try {
          const tab = await context.newPage();
          const origin404 = new URL(x.testSiteURL + "/");
          origin404.searchParams.set("siteId", siteA);
          origin404.searchParams.set("privateFixture", "must-not-send-in-404");
          if (status === 404)
            origin404.searchParams.set("__e2e_document_status", "404");
          const script = tab.waitForResponse((r) =>
            r.url().startsWith(origin + "/script.js?"),
          );
          let admitted404: string | null = null;
          if (enabled) {
            tab.on("response", (r) => {
              const data = r.request().postData();
              if (
                r.url() === origin + "/submit" &&
                data?.includes('"#404"') &&
                r.status() === 204
              ) {
                admitted404 = data;
              }
            });
          }
          expect((await tab.goto(origin404.href))?.status()).toBe(status);
          const bytes = await (await script).body();
          const code = bytes.toString("utf8");
          expect(code.includes('"#404"')).toBe(enabled);
          expect(code.includes("reportNotFound")).toBe(enabled);
          await tab.waitForFunction(
            () =>
              typeof Reflect.get(window, "insightflare")?.track === "function",
          );
          if (enabled) {
            await expect.poll(() => admitted404).not.toBeNull();
            const batch = JSON.parse(admitted404!);
            const observation = batch.records.find(
              (r: { name?: string }) => r.name === "#404",
            );
            expect(observation.context).toEqual({
              hostname: origin404.hostname,
              pathname: origin404.pathname,
            });
            expect(observation.properties).toEqual({
              status: 404,
              detection: status === 404 ? "http_status" : "configured_path",
            });
            expect(
              await tab.evaluate(() =>
                Reflect.get(window, "insightflare").reportNotFound(),
              ),
            ).toBe(false);
          }
          return {
            raw: bytes.length,
            gzip: gzipSync(bytes).length,
            brotli: brotliCompressSync(bytes).length,
          };
        } finally {
          await context.close();
        }
      }
      const off404 = await browser404(false);
      const browserRoute = new URL(x.testSiteURL + "/").pathname;
      expect(
        (
          await apiRequest(page, "POST", endpoint, {
            siteId: siteA,
            config: {
              trackerFeatures: {
                visitor: true,
                hints: true,
                pageview: true,
                spa: true,
                lifecycle: true,
                click: true,
                form: true,
                debug: true,
                deferred: false,
                queue: false,
                notFound: { configuredPaths: [browserRoute] },
              },
            },
          })
        ).status,
      ).toBe(200);
      const on404 = await browser404(true);
      await browser404(true, 404);
      expect(on404.raw).toBeGreaterThan(off404.raw);
      console.log(
        "[SDK 404 script bytes]",
        JSON.stringify({ off: off404, on: on404 }),
      );
      await expect
        .poll(() => read(siteA, "system:#404"))
        .toEqual([expect.objectContaining({ measures: { count: 2 } })]);
      expect(await read(siteB, "system:#404")).toEqual([]);

      const siteURL = origin + "/en/app/plugin-e2e-owner/plugin-e2e-a/settings";
      await page.goto(siteURL);
      const plugins = page.getByRole("region", {
        name: "Plugins",
        exact: true,
      });
      const cards = plugins.locator("[data-tracker-plugin]");
      await expect(cards).toHaveCount(TRACKER_FEATURES.length);
      const cardKeys = await cards.evaluateAll((nodes) =>
        nodes.map((card) => card.getAttribute("data-tracker-plugin")).sort(),
      );
      expect(cardKeys).toEqual([...TRACKER_FEATURES].sort());
      await expect(
        plugins.locator("#tracker-plugin-htmlMedia"),
      ).not.toBeChecked();
      const webMcpCard = plugins.locator('[data-tracker-plugin="webMcp"]');
      await expect(webMcpCard.getByRole("switch")).not.toBeChecked();
      const groups = plugins.locator("[data-plugin-group]");
      await expect(groups).toHaveCount(6);
      const groupCardsByKey = await groups.evaluateAll((sections) =>
        sections.map((section) => ({
          group: section.getAttribute("data-plugin-group"),
          keys: Array.from(
            section.querySelectorAll("[data-tracker-plugin]"),
            (card) => card.getAttribute("data-tracker-plugin"),
          ),
        })),
      );
      expect(groupCardsByKey).toEqual([
        {
          group: "collection",
          keys: [
            "visitor",
            "hints",
            "pageview",
            "spa",
            "lifecycle",
            "notFound",
            "pwa",
            "siteSearch",
            "engagement",
          ],
        },
        {
          group: "links",
          keys: [
            "click",
            "outbound",
            "internalLinks",
            "fileDownloads",
            "contactLinks",
            "elementClick",
            "elementImpression",
            "shareTracking",
            "anchorNavigation",
            "uiInteraction",
          ],
        },
        {
          group: "forms",
          keys: [
            "form",
            "formInteraction",
            "formField",
            "fileSelection",
            "clipboard",
            "printTracking",
            "customDom",
          ],
        },
        {
          group: "media",
          keys: [
            "htmlMedia",
            "youtube",
            "vimeo",
            "vitals",
            "networkConnectivity",
          ],
        },
        { group: "integrations", keys: ["webMcp", "dataLayer", "commerce"] },
        { group: "privacy", keys: ["cmp", "debug", "deferred", "queue"] },
      ]);
      for (const group of await groups.all()) {
        const groupCards = await group.locator("[data-tracker-plugin]").count();
        const rows = group.locator("[data-plugin-row]");
        expect(groupCards).toBeGreaterThan(0);
        await expect(rows).toHaveCount(Math.ceil(groupCards / 2));
        for (const [index, row] of (await rows.all()).entries()) {
          await expect(row.locator("[data-tracker-plugin]")).toHaveCount(
            index === Math.floor(groupCards / 2) ? 1 : 2,
          );
        }
      }
      for (const card of await cards.all()) {
        await expect(card.locator("[data-slot=card-title]")).not.toBeEmpty();
        await expect(card.locator("[data-plugin-name]")).toHaveText(
          (await card.getAttribute("data-tracker-plugin"))!,
        );
        await expect(
          card.locator("[data-slot=disclosure-trigger]"),
        ).toBeVisible();
        await expect(
          card.locator("[data-slot=card-description]"),
        ).not.toBeEmpty();
        await expect(card.locator("[data-plugin-bytes]")).toHaveText(
          /^[\d,]+ B$/,
        );
        await expect(card.locator("[data-plugin-status]")).toHaveCount(0);
        await expect(card.locator("[data-plugin-metadata]")).toBeVisible();
        await expect(
          card.getByRole("button", {
            name: "Plugin documentation",
            exact: true,
          }),
        ).toBeVisible();
      }
      // An empty tool list must not make an experimental adapter operational.
      const webToggle = webMcpCard.locator("#tracker-plugin-webMcp");
      await webToggle.click();
      await expect(
        webMcpCard.locator('[data-plugin-status="invalid"]'),
      ).toBeVisible();
      await webMcpCard.getByLabel("Allowed tool keys").fill("search_docs");
      await expect(
        webMcpCard.locator('[data-plugin-status="pendingEnable"]'),
      ).toBeVisible();
      await expect(
        webMcpCard.getByLabel("Concurrent calls (1–32)"),
      ).toHaveValue("4");
      await expect(
        webMcpCard.getByLabel("Include classified failure reasons"),
      ).not.toBeChecked();
      await webToggle.click();
      await expect(webMcpCard.locator("[data-plugin-status]")).toHaveCount(0);
      const clickDocs = plugins.locator('[data-tracker-plugin="click"]');
      const collapsedHeight = await clickDocs.evaluate(
        (element) => element.getBoundingClientRect().height,
      );
      const documentation = clickDocs.locator(
        "[data-slot=disclosure-content] #tracker-plugin-click-documentation",
      );
      await clickDocs
        .getByRole("button", { name: "Plugin documentation", exact: true })
        .click();
      await expect(documentation.locator("pre").first()).toContainText(
        'data-insightflare-event="cta_click"',
      );
      await expect(
        documentation
          .locator('code[data-language="html"] .text-syntax-name')
          .first(),
      ).toBeVisible();
      await expect(
        documentation
          .locator('code[data-language="javascript"] .text-syntax-name')
          .first(),
      ).toBeVisible();
      await expect
        .poll(() =>
          clickDocs.evaluate(
            (element) => element.getBoundingClientRect().height,
          ),
        )
        .toBeGreaterThan(collapsedHeight + 100);
      await clickDocs
        .getByRole("button", { name: "Hide documentation", exact: true })
        .click();
      await expect(documentation).toHaveCount(0);
      await expect
        .poll(() =>
          clickDocs.evaluate(
            (element) => element.getBoundingClientRect().height,
          ),
        )
        .toBeCloseTo(collapsedHeight, 0);
      await expect(
        plugins.getByRole("switch", { name: "Outbound clicks", exact: true }),
      ).toBeVisible();
      await expect(
        plugins
          .getByRole("group", { name: "Web performance" })
          .getByRole("slider"),
      ).toBeVisible();
      await expect(
        plugins.getByRole("switch", { name: "Pageviews", exact: true }),
      ).toBeChecked({ timeout: 30_000 });
      await expect(plugins.locator("#tracker-plugin-queue")).not.toBeChecked();
      await expect(
        plugins.locator("#tracker-plugin-deferred"),
      ).not.toBeChecked();
      await plugins.locator("#tracker-plugin-queue").click();
      await plugins.getByLabel("Wait (ms)", { exact: true }).fill("240");
      await plugins.locator("#tracker-plugin-deferred").click();
      await plugins.getByLabel("Expiry (seconds)", { exact: true }).fill("90");
      const paths404 = plugins.getByLabel("Exact error-page paths", {
        exact: true,
      });
      await expect(paths404).toHaveValue(browserRoute);
      await paths404.fill("https://example.com/not-allowed");
      await expect(
        plugins.getByRole("button", { name: "Save plugins", exact: true }),
      ).toBeDisabled();
      await paths404.fill("");
      const saved = page.waitForResponse(
        (r) => r.url().includes(endpoint) && r.request().method() === "POST",
      );
      await plugins
        .getByRole("button", { name: "Save plugins", exact: true })
        .click();
      expect((await saved).status()).toBe(200);
      await page.reload();
      await expect(
        plugins.getByLabel("Wait (ms)", { exact: true }),
      ).toHaveValue("240");
      await expect(
        plugins.getByLabel("Expiry (seconds)", { exact: true }),
      ).toHaveValue("90");

      await expect(paths404).toHaveValue("");
      const pathlessContext = await browser.newContext();
      try {
        const tab = await pathlessContext.newPage();
        const url = new URL("/unconfigured-view", x.testSiteURL);
        url.searchParams.set("siteId", siteA);
        url.searchParams.set("privateFixture", "do-not-send-this");
        expect((await tab.goto(url.href))?.status()).toBe(200);
        await tab.waitForFunction(
          () =>
            typeof Reflect.get(window, "insightflare")?.reportNotFound ===
            "function",
        );
        const report = tab.waitForResponse(
          (r) =>
            r.url() === origin + "/submit" &&
            r.status() === 204 &&
            r.request().postData()?.includes('"#404"') === true,
        );
        expect(
          await tab.evaluate(() => {
            const tracker = Reflect.get(window, "insightflare");
            const result = [
              tracker.reportNotFound("local-view"),
              tracker.reportNotFound("local-view"),
            ];
            tracker.flush();
            return result;
          }),
        ).toEqual([true, false]);
        const rows = (await report)
          .request()
          .postDataJSON()
          .records.filter(
            (record: { name?: string }) => record.name === "#404",
          );
        expect(rows).toHaveLength(1);
        expect(rows[0].context).toEqual({
          hostname: url.hostname,
          pathname: "/__insightflare_path_withheld__",
        });
        expect(rows[0].properties).toEqual({
          status: 404,
          detection: "router",
        });
        expect(await read(siteB, "system:#404")).toEqual([]);
      } finally {
        await pathlessContext.close();
      }
      await expect
        .poll(() => read(siteA, "system:#404"))
        .toEqual([expect.objectContaining({ measures: { count: 3 } })]);
      // Follow the same discoverable path as a site owner, without inspecting
      // recorded payload URLs or trying to attribute the pathless observation.
      const reportTab = await page.context().newPage();
      try {
        await reportTab.goto(siteURL.replace(/settings$/, "events"));
        const [reportResponse] = await Promise.all([
          reportTab.waitForResponse(
            (r) => {
              const u = new URL(r.url());
              return (
                u.pathname === "/api/private/event-type-detail" &&
                u.searchParams.get("eventKey") === "system:#404"
              );
            },
            { timeout: 25_000 },
          ),
          reportTab
            .getByRole("link", { name: "404 views", exact: true })
            .click(),
        ]);
        expect(reportResponse.status()).toBe(200);
        expect(new URL(reportTab.url()).searchParams.get("detail")).toBe(
          "system:#404",
        );
        const payload = await reportResponse.json();
        expect(payload.summary.events).toBe(3);
        expect(payload.notFoundReport.unattributedEvents).toBe(1);
        const row = payload.notFoundReport.pages.find(
          (r: { pathname: string }) => r.pathname === browserRoute,
        );
        expect(row).toMatchObject({
          hostname: new URL(x.testSiteURL).hostname,
          events: 2,
          affectedVisits: 2,
        });
        expect(row.visits).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(payload.notFoundReport)).not.toMatch(
          /privateFixture|must-not-send|__insightflare_path_withheld__/,
        );
        const table = reportTab.getByRole("table").filter({
          has: reportTab.getByRole("columnheader", { name: "404 rate" }),
        });
        await expect(
          table.getByText(
            new Intl.NumberFormat("en", {
              style: "percent",
              maximumFractionDigits: 1,
            }).format(2 / row.visits),
            { exact: true },
          ),
        ).toBeVisible();
        await expect(
          reportTab.getByText("HTTP response", { exact: true }),
        ).toBeVisible();
        await expect(
          reportTab.getByText("Router", { exact: true }),
        ).toBeVisible();
        await test.info().attach("404-report-real-visits", {
          body: await table.screenshot(),
          contentType: "image/png",
        });
        console.log(
          "[SDK 404 report]",
          JSON.stringify({
            events: payload.summary.events,
            affected: row.affectedVisits,
            visits: row.visits,
            unattributed: payload.notFoundReport.unattributedEvents,
          }),
        );
      } finally {
        await reportTab.close();
      }
      const outboundTrigger = plugins.locator("#tracker-plugin-outbound");
      await expect(outboundTrigger).toBeChecked();
      await outboundTrigger.click();
      await expect(
        plugins.locator(
          '[data-tracker-plugin="outbound"] [data-plugin-status]',
        ),
      ).toHaveAttribute("data-plugin-status", "pendingDisable");
      const outboundStatus = plugins.locator(
        '[data-tracker-plugin="outbound"] [data-plugin-status-region]',
      );
      await expect
        .poll(() =>
          outboundStatus.evaluate(
            (element) => element.getBoundingClientRect().height,
          ),
        )
        .toBeGreaterThan(0);
      await outboundTrigger.click();
      await expect(outboundStatus.locator("[data-plugin-status]")).toHaveCount(
        0,
      );
      await expect
        .poll(() =>
          outboundStatus.evaluate(
            (element) => element.getBoundingClientRect().height,
          ),
        )
        .toBeCloseTo(0, 0);
      await outboundTrigger.click();
      await expect(
        outboundStatus.locator("[data-plugin-status]"),
      ).toHaveAttribute("data-plugin-status", "pendingDisable");
      const toggled = page.waitForResponse(
        (r) => r.url().includes(endpoint) && r.request().method() === "POST",
      );
      await plugins
        .getByRole("button", { name: "Save plugins", exact: true })
        .click();
      expect((await toggled).status()).toBe(200);
      await clickLink(siteB, true);
      await clickLink(siteA, false);
      await clickLink(siteB, true);
      await expect
        .poll(() => read(siteA, "system:#outbound_click"))
        .toEqual([expect.objectContaining({ measures: { count: 1 } })]);
      expect(await read(siteA, "custom:outbound_click")).toEqual([
        expect.objectContaining({ measures: { count: 1 } }),
      ]);
      await expect
        .poll(() => read(siteB, "system:#outbound_click"))
        .toEqual([expect.objectContaining({ measures: { count: 2 } })]);
      await page.getByRole("link", { name: "Events", exact: true }).click();
      await page
        .getByRole("button", { name: "Outbound links", exact: true })
        .click();
      await expect(
        page.getByText("Destination domains", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Destination URLs", { exact: true }),
      ).toBeVisible();
      for (const destination of [
        "outbound.example.test",
        "https://outbound.example.test/fixture",
      ]) {
        const row = page
          .getByRole("listitem")
          .filter({ has: page.getByText(destination, { exact: true }) });
        await expect(row.locator("span[aria-label]")).toHaveText("1");
      }
      await expect(
        page.getByRole("link", { name: "Configure outbound tracking" }),
      ).toHaveAttribute(
        "href",
        "/en/app/plugin-e2e-owner/plugin-e2e-a/settings#site-settings-plugins",
      );
    } finally {
      expect((await setClock(previousNow)).status).toBe(200);
    }
  });
}

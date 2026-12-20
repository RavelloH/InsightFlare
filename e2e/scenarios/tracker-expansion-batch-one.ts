import { brotliCompressSync, gzipSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const config = {
  notFound: true,
  fileDownloads: {
    extensions: ["pdf"],
    allowedPaths: ["/downloads/public-guide.pdf"],
    excludedPaths: ["/private/"],
    fileKeys: ["guide"],
  },
  contactLinks: { channels: ["email"], keys: [] },
  shareTracking: { channels: ["copy_link"], keys: [] },
  elementClick: { markers: [{ key: "pricing_cta", group: "pricing" }] },
  elementImpression: {
    markers: [{ key: "pricing_cta", group: "pricing" }],
    threshold: 50,
    minVisibleMs: 150,
    maxObserved: 4,
  },
  formInteraction: {
    rules: [{ key: "contact", type: "contact" }],
    startOn: ["input"],
  },
  clipboard: { rules: [{ key: "example", type: "code" }] },
  webMcp: {
    toolKeys: ["lookup"],
    maxConcurrent: 2,
    maxPerMinute: 5,
    recordErrors: true,
  },
};
const expected = {
  "#404": 1,
  "#file_download": 2,
  "#contact_click": 1,
  "#share": 1,
  "#element_click": 2,
  "#element_impression": 1,
  "#form_start": 1,
  "#form_submit": 2,
  "#copy": 1,
  "#webmcp_call": 1,
};
const eventNames = Object.keys(expected);
const fixturePath = "/e2e-batch-one-private-page";
const fixtureHtml = (siteId: string) =>
  '<!doctype html><meta charset="utf-8">' +
  '<button id="cta" data-insightflare-click="pricing_cta" data-insightflare-impression="pricing_cta"><span>InternalTitleCanary</span></button>' +
  '<form id="contact" data-insightflare-form="contact"><label>Contact<input id="form-input"></label><button type="submit">Submit</button></form>' +
  '<button id="copy" data-insightflare-copy="example" data-insightflare-copy-app>Copy example</button>' +
  '<button id="tool">Run app tool</button><button id="not-found">Report from the router</button>' +
  '<a id="local-file" download="RenamedFileCanary" href="/downloads/public-guide.pdf?file=LocalQueryCanary" data-insightflare-contact="email" data-insightflare-share="copy_link">Download here</a>' +
  '<a id="contact-link" href="mailto:privacy@example.test" data-insightflare-contact="email" data-insightflare-share="copy_link">Contact</a>' +
  '<button id="share-link" data-insightflare-share="copy_link">Share</button>' +
  '<div data-insightflare-private><a id="private-file" download href="/downloads/public-guide.pdf">Private download</a></div>' +
  '<a id="outside-file" href="https://cdn.example.test/ExternalFilenameCanary.pdf?token=ExternalQueryCanary#ExternalHashCanary">Download elsewhere</a>' +
  '<a id="blob-file" download="BlobFilenameCanary" href="blob:https://cdn.example.test/BlobUrlCanary">Unmarked blob</a>' +
  '<script src="/script.js?siteId=' +
  encodeURIComponent(siteId) +
  '"></script>' +
  "<script>" +
  "window.fixtureStates = {};" +
  "const s = window.insightflare;" +
  'for (const link of document.querySelectorAll("a[href]")) link.addEventListener("click", e => e.preventDefault());' +
  'document.querySelector("#contact").addEventListener("submit", e => {' +
  "e.preventDefault(); window.fixtureStates.nativeSubmit = e.isTrusted;" +
  'window.fixtureStates.formConfirmed = s.beginFormAttempt?.(e.target, e)?.("success") ?? false;' +
  "});" +
  'document.querySelector("#copy").addEventListener("click", async e => {' +
  "const complete = s.beginCopy?.(e.currentTarget); window.fixtureStates.copyGesture = e.isTrusted;" +
  'await navigator.clipboard.writeText("ClipboardContentCanary");' +
  'window.fixtureStates.copyConfirmed = complete?.("confirmed") ?? false;' +
  "});" +
  'document.querySelector("#tool").addEventListener("click", () => {' +
  'const complete = s.beginWebMcpCall?.("lookup"); window.fixtureStates.toolConfirmed = complete?.("failure", "timeout") ?? false;' +
  "});" +
  'document.querySelector("#not-found").addEventListener("click", () => {' +
  'window.fixtureStates.first404 = s.reportNotFound?.("RouterKeyCanary") ?? false;' +
  'window.fixtureStates.repeat404 = s.reportNotFound?.("RouterKeyCanary") ?? false;' +
  "});" +
  "</script>";

type WireRecord = {
  name?: string;
  context: Record<string, unknown>;
  properties: Record<string, unknown>;
};

function scriptSizes(raw: Buffer) {
  return {
    raw: raw.byteLength,
    gzip: gzipSync(raw).byteLength,
    brotli: brotliCompressSync(raw).byteLength,
  };
}

export function registerTrackerExpansionBatchOne(x: E2eContext) {
  test("first batch browser observations stay isolated and reach the D1 report", async ({
    page,
    browser,
    baseURL,
  }, testInfo) => {
    test.setTimeout(240_000);
    if (!baseURL) throw new Error("The local E2E runner URL is required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw new Error("Batch-one fixture must not use a production endpoint");
    await page
      .context()
      .route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
          ? route.continue()
          : route.abort("blockedbyclient"),
      );

    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(clock.status).toBe(200);
    const oldClock = clock.payload?.data?.nowMs;
    if (oldClock === undefined) throw new Error("Missing local test clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    try {
      expect((await setClock(Date.now())).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const username = "batch-one-plugin-owner";
      const password = "batch-one-plugin-fixture-only";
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

      const siteIds: string[] = [];
      for (const name of ["batch-one-on", "batch-one-off"]) {
        const site = await apiRequest<{ id: string }>(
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
        expect(site.status).toBe(200);
        siteIds.push(site.payload.data!.id);
      }
      const [enabledId, disabledId] = siteIds;
      await signIn(page, username, password);
      for (const [siteId, enabled] of [
        [enabledId, true],
        [disabledId, false],
      ] as const) {
        const update = await apiRequest(
          page,
          "POST",
          "/api/private/admin/site-config",
          {
            siteId,
            config: {
              trackingStrength: "strong",
              domainWhitelist: [hostname],
              botProtectionEnabled: false,
              autoTrackOutboundLinks: false,
              trackQueryParams: true,
              trackHash: true,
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
                ...(enabled
                  ? config
                  : Object.fromEntries(
                      Object.keys(config).map((feature) => [feature, false]),
                    )),
              },
            },
          },
        );
        expect(update.status, "save bounded config for " + siteId).toBe(200);
      }

      async function exercise(siteId: string, enabled: boolean) {
        const context = await browser.newContext({
          permissions: ["clipboard-read", "clipboard-write"],
          serviceWorkers: "block",
        });
        try {
          await context.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort("blockedbyclient");
            if (url.pathname === fixturePath) {
              // Only the document is a synthetic fixture. The script, collector,
              // and analytics requests go unmodified to the real local Worker.
              return route.fulfill({
                contentType: "text/html",
                body: fixtureHtml(siteId),
              });
            }
            await route.continue();
          });
          const tab = await context.newPage();
          const capture: Array<{ rows: WireRecord[]; referer?: string }> = [];
          const statusCodes: number[] = [];
          const pageErrors: string[] = [];
          tab.on("pageerror", (e) => pageErrors.push(e.message));
          tab.on("response", async (response) => {
            const request = response.request();
            if (
              request.url() !== origin + "/submit" ||
              request.method() !== "POST"
            )
              return;
            const rows = (request.postDataJSON() as { records: WireRecord[] })
              .records;
            const referer = await request.headerValue("referer");
            capture.push({ rows, referer: referer ?? undefined });
            statusCodes.push(response.status());
          });
          const scriptResponse = tab.waitForResponse((r) =>
            r.url().startsWith(origin + "/script.js?"),
          );
          await tab.goto(
            origin + fixturePath + "?query=PageQueryCanary#PageHashCanary",
          );
          const script = await scriptResponse;
          expect(script.status()).toBe(200);
          const sdk = await script.headerValue("x-insightflare-sdk");
          expect(sdk).toMatch(/^7;/);
          const listed = (sdk?.split("features=")[1] ?? "").split(",");
          const raw = await script.body();
          const body = raw.toString("utf8");
          for (const key of Object.keys(config))
            expect(listed.includes(key), key).toBe(enabled);
          for (const key of eventNames)
            expect(body.includes(JSON.stringify(key)), key).toBe(enabled);
          for (const token of [
            "beginFormAttempt",
            "beginCopy",
            "beginWebMcpCall",
            "reportNotFound",
            "reportFileDownload",
            "no-referrer",
          ])
            expect(body.includes(token), token).toBe(enabled);

          await tab.locator("#cta span").click();
          await tab.locator("#cta").press("Enter");
          await tab.locator("#form-input").pressSequentially("FormValueCanary");
          await tab
            .getByRole("button", { name: "Submit", exact: true })
            .click();
          await tab.locator("#copy").click();
          await expect
            .poll(() => tab.evaluate(() => navigator.clipboard.readText()))
            .toBe("ClipboardContentCanary");
          await tab.locator("#tool").click();
          await tab.locator("#not-found").click();
          await tab.locator("#local-file").click();
          await tab.locator("#contact-link").click();
          await tab.locator("#share-link").click();
          await tab.locator("#private-file").click();
          await tab.locator("#outside-file").press("Enter");
          await tab.locator("#blob-file").click();

          const states = () =>
            tab.evaluate(() => Reflect.get(window, "fixtureStates"));
          await expect.poll(states).toMatchObject({
            nativeSubmit: true,
            formConfirmed: enabled,
            copyGesture: true,
            copyConfirmed: enabled,
            toolConfirmed: enabled,
            first404: enabled,
            repeat404: false,
          });
          const countEvents = () => {
            const rows = capture
              .flatMap((post) => post.rows)
              .filter((row) => row.name && eventNames.includes(row.name));
            return Object.fromEntries(
              eventNames.map((name) => [
                name,
                rows.filter((row) => row.name === name).length,
              ]),
            );
          };
          // Drain the enabled observers, or give the disabled fixture the same
          // opportunity to send. The report's zeroes are checked after a real
          // manual control event has traversed the same collector.
          if (enabled) await expect.poll(countEvents).toEqual(expected);
          const controlName = "batch_one_transport_control";
          const control = tab.waitForResponse(
            (r) =>
              r.url() === origin + "/submit" &&
              (r.request().postData() ?? "").includes(controlName),
          );
          await tab.evaluate(
            (name) => Reflect.get(window, "insightflare").track(name),
            controlName,
          );
          expect((await control).status()).toBe(204);
          expect(countEvents()).toEqual(
            enabled
              ? expected
              : Object.fromEntries(eventNames.map((name) => [name, 0])),
          );
          const strictPosts = capture.filter((post) =>
            post.rows.some((row) => row.name && eventNames.includes(row.name)),
          );
          for (const post of strictPosts) {
            expect(
              post.referer,
              "same-origin Referer can expose a redacted URL even with a minimal JSON payload",
            ).toBeUndefined();
            for (const row of post.rows) {
              expect(row.context).toEqual({
                hostname,
                pathname: "/__insightflare_path_withheld__",
              });
            }
            expect(JSON.stringify(post.rows)).not.toMatch(
              /Canary|e2e-batch-one-private-page/,
            );
          }
          if (enabled) {
            const properties = (name: string) =>
              strictPosts
                .flatMap((post) => post.rows)
                .filter((row) => row.name === name)
                .map((row) => row.properties);
            expect(properties("#file_download")).toEqual(
              expect.arrayContaining([
                {
                  host: hostname,
                  path: "/downloads/public-guide.pdf",
                  extension: "pdf",
                  external: false,
                  method: "download_attribute",
                },
                {
                  host: "cdn.example.test",
                  extension: "pdf",
                  external: true,
                  method: "link",
                },
              ]),
            );
            expect(properties("#element_click")).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  elementKey: "pricing_cta",
                  method: "pointer",
                }),
                expect.objectContaining({
                  elementKey: "pricing_cta",
                  method: "keyboard",
                }),
              ]),
            );
            expect(properties("#form_submit")).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  outcome: "attempt",
                  method: "native",
                }),
                expect.objectContaining({ outcome: "success", method: "app" }),
              ]),
            );
            expect(properties("#copy")).toEqual([
              {
                elementKey: "example",
                contentType: "code",
                method: "app",
                outcome: "confirmed",
              },
            ]);
            expect(properties("#webmcp_call")).toEqual([
              expect.objectContaining({
                toolKey: "lookup",
                outcome: "failure",
                invocation: "app_adapter",
                errorCode: "timeout",
              }),
            ]);
          }
          expect(statusCodes.every((status) => status === 204)).toBe(true);
          expect(pageErrors).toEqual([]);
          return scriptSizes(raw);
        } finally {
          await context.close();
        }
      }

      const on = await exercise(enabledId, true);
      const off = await exercise(disabledId, false);
      for (const encoding of ["raw", "gzip", "brotli"] as const)
        expect(on[encoding]).toBeGreaterThan(off[encoding]);
      console.log("[SDK batch one script bytes]", JSON.stringify({ on, off }));
      await testInfo.attach("batch-one-served-script-sizes", {
        contentType: "application/json",
        body: JSON.stringify(
          {
            on,
            off,
            delta: {
              raw: on.raw - off.raw,
              gzip: on.gzip - off.gzip,
              brotli: on.brotli - off.brotli,
            },
            method:
              "raw HTTP script response body; gzip and Brotli are deterministic Node compression of those bytes",
          },
          null,
          2,
        ),
      });

      async function reportCount(siteId: string, key: string) {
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
        const { data } = (await response.json()) as {
          data: { rows: Array<{ measures: { count: number } }> };
        };
        return data.rows.reduce((count, row) => count + row.measures.count, 0);
      }
      for (const id of siteIds) {
        await expect
          .poll(async () => {
            await x.flushSite(page, id);
            return reportCount(id, "custom:batch_one_transport_control");
          })
          .toBe(1);
      }
      for (const [name, count] of Object.entries(expected)) {
        const key = "system:" + name;
        await expect
          .poll(
            async () => {
              await x.flushSite(page, enabledId);
              return reportCount(enabledId, key);
            },
            { message: key + " reaches the enabled site's report" },
          )
          .toBe(count);
        expect(
          await reportCount(disabledId, key),
          key + " isolated from opt-out site",
        ).toBe(0);
      }

      // Navigate the same private system-event links exposed to a site owner.
      const reportsURL =
        origin + "/en/app/" + username + "/batch-one-on/events";
      for (const [label, key, identifyingText] of [
        [
          "File download intents",
          "system:#file_download",
          "Approved local paths",
        ],
        ["Form interaction", "system:#form_submit", "App-reported successes"],
        ["Clipboard activity", "system:#copy", "Confirmed by the app"],
        ["WebMCP tool calls", "system:#webmcp_call", "Timed calls"],
      ] as const) {
        await page.goto(reportsURL);
        const link = page.getByRole("link", { name: label, exact: true });
        const [response] = await Promise.all([
          page.waitForResponse(
            (response) => {
              const url = new URL(response.url());
              return (
                url.pathname === "/api/private/event-type-detail" &&
                url.searchParams.get("eventKey") === key
              );
            },
            { timeout: 25_000 },
          ),
          link.click(),
        ]);
        expect(response.status(), label + " private report").toBe(200);
        await expect
          .poll(() => new URL(page.url()).searchParams.get("detail"))
          .toBe(key);
        await expect(
          page.getByText(identifyingText, { exact: true }).first(),
        ).toBeVisible();
      }
      await page.goto(reportsURL);
      await page
        .getByRole("button", { name: "Element reports", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Element impressions", exact: true })
        .click({ timeout: 15_000 });
      await expect
        .poll(() => new URL(page.url()).searchParams.get("detail"))
        .toBe("system:#element_impression");
      await expect(
        page.getByText("Elements by event count", { exact: true }),
      ).toBeVisible();
    } finally {
      expect((await setClock(oldClock)).status).toBe(200);
    }
  });
}

export { config as batchOneSizeFixture };

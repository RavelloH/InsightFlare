import { brotliCompressSync, gzipSync } from "node:zlib";

import { expect, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const path = "/e2e-batch-two-private";
const projectedFeatureSettings = {
  cmp: { provider: "explicit", category: "analytics", timeoutMs: 1000 },
  htmlMedia: {
    mediaKeys: ["intro"],
    mediaTypes: ["audio"],
    milestones: [50],
    reportPause: false,
  },
  siteSearch: {
    searchKeys: ["docs"],
    routes: [{ path, mode: "app", queryKeys: [], searchKey: "docs" }],
    terms: [],
  },
  internalLinks: { paths: ["/approved-guide"], hosts: [], keys: [] },
  contactLinks: { channels: ["email"], keys: [] },
  shareTracking: { channels: ["copy_link"], keys: [] },
  formField: {
    rules: [
      { key: "topic", type: "text", formKey: "preferences", valid: true },
    ],
  },
  dataLayer: {
    maxPerMinute: 10,
    rules: [
      {
        source: "sign_up",
        target: "batch_two_signup",
        fields: [
          { from: "method", to: "method", type: "enum", values: ["email"] },
        ],
      },
    ],
  },
  commerce: {
    maxPerMinute: 10,
    quoteCurrency: "JPY",
    itemKeys: [],
    categories: [],
    targets: { begin_checkout: "batch_two_checkout" },
  },
};
const expected = {
  "#site_search": 1,
  "#internal_click": 1,
  "#contact_click": 1,
  "#share": 1,
  "#form_field": 1,
  "#media_start": 1,
  "#media_progress": 1,
  "#media_end": 1,
  batch_two_signup: 1,
  batch_two_checkout: 1,
};

function audioFixture() {
  const rate = 8000;
  const samples = rate * 3;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  return "data:audio/wav;base64," + wav.toString("base64");
}
function pageFixture(site: string) {
  return (
    '<!doctype html><meta charset=utf-8><script src="/script.js?siteId=' +
    encodeURIComponent(site) +
    '"></script>' +
    '<a id="internal" href="/approved-guide?q=privateCanary" data-fixture-link>Internal</a>' +
    '<a id="contact" href="mailto:privateCanary@example.test" data-fixture-link>Contact</a>' +
    '<button id="share" data-insightflare-share="copy_link">Share</button>' +
    '<form data-insightflare-form="preferences"><label>Topic<input data-insightflare-field="topic" data-insightflare-valid="false"></label><button id="save">Submit</button></form>' +
    '<button id="play">Play</button><audio id="player" data-insightflare-media-key="intro" src="' +
    audioFixture() +
    '"></audio>' +
    '<script>document.querySelectorAll("[data-fixture-link]").forEach(a=>a.onclick=e=>e.preventDefault());' +
    'document.querySelector("form").onsubmit=e=>e.preventDefault();' +
    'document.querySelector("#play").onclick=()=>document.querySelector("#player").play();</script>'
  );
}

export function registerTrackerExpansionBatchTwo(x: E2eContext) {
  test("second batch private browser observations require consent and reach D1", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(260_000);
    if (!baseURL) throw Error("local E2E URL required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("not local");
    const username = "batch-two-owner";
    const password = "fixture-batch-two-only";
    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const before = clock.payload?.data?.nowMs;
    if (before === undefined) throw Error("missing fixture clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    try {
      expect((await setClock(Date.now())).status).toBe(200);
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
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: user.payload.data!.team.id,
          name: "batch-two-on",
          domain: "batch-two-on.example.test",
          publicEnabled: false,
          publicSlug: "batch-two-on",
        },
      );
      expect(site.status).toBe(200);
      const siteId = site.payload.data!.id;
      await signIn(page, username, password);
      const save = async (enabled: boolean) =>
        apiRequest(page, "POST", "/api/private/admin/site-config", {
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
                ? projectedFeatureSettings
                : Object.fromEntries(
                    Object.keys(projectedFeatureSettings).map((key) => [
                      key,
                      false,
                    ]),
                  )),
            },
          },
        });
      expect((await save(false)).status).toBe(200);
      const script = () =>
        page.request.get("/script.js?siteId=" + encodeURIComponent(siteId), {
          headers: { referer: origin + path },
        });
      const off = await script();
      expect(off.status()).toBe(200);
      const offBytes = await off.body();
      expect((await save(true)).status).toBe(200);
      const on = await script();
      expect(on.status()).toBe(200);
      const onBytes = await on.body();
      const bytes = (b: Buffer) => ({
        raw: b.length,
        gzip: gzipSync(b).length,
        brotli: brotliCompressSync(b).length,
      });
      console.log(
        "[SDK batch two script bytes]",
        JSON.stringify({ on: bytes(onBytes), off: bytes(offBytes) }),
      );
      expect(onBytes.length).toBeGreaterThan(offBytes.length);
      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        const tab = await context.newPage();
        const requests: Array<{
          referer: string | undefined;
          rows: Array<{ name: string; context: unknown; properties: unknown }>;
        }> = [];
        const errors: string[] = [];
        const submitStatuses: number[] = [];
        tab.on("response", (response) => {
          if (new URL(response.url()).pathname === "/submit")
            submitStatuses.push(response.status());
        });
        tab.on("pageerror", (error) => errors.push(error.message));
        await context.route("**/*", async (r) => {
          const req = r.request();
          const u = new URL(req.url());
          if (u.protocol === "data:") return r.continue();
          if (u.origin !== origin) return r.abort();
          if (u.pathname === path)
            return r.fulfill({
              contentType: "text/html",
              body: pageFixture(siteId),
            });
          if (u.pathname === "/submit") {
            requests.push({
              referer: (await req.allHeaders()).referer,
              rows: req.postDataJSON().records,
            });
          }
          return r.continue();
        });
        await tab.goto(origin + path + "?token=privateCanary#privateCanary");
        const find = () => requests.flatMap((post) => post.rows);
        await tab.locator("#internal").click();
        const invoke = async (key: string) =>
          tab.evaluate((n) => {
            const a = Reflect.get(window, "insightflare");
            return [
              a.reportSiteSearch({
                executionKey: n,
                searchKey: "docs",
                resultCount: 0,
              }),
              a.reportDataLayer("sign_up", {
                method: "email",
                private: "privateCanary",
              }),
              a.reportCommerce("begin_checkout", {
                currency: "JPY",
                quotedValueMinor: 500,
                itemCount: 2,
                orderId: "privateCanary",
              }),
            ];
          }, key);
        expect(await invoke("blocked")).toEqual([false, false, false]);
        expect(find()).toEqual([]);
        await tab.evaluate(() =>
          Reflect.get(window, "insightflare").setAnalyticsConsent(
            "analytics",
            "granted",
          ),
        );
        await tab.locator("#internal").click();
        await tab.locator("#contact").click();
        await tab.locator("#share").click();
        await tab.getByLabel("Topic").fill("privateCanary");
        await tab.locator("#save").click();
        expect(await invoke("allowed")).toEqual([true, true, true]);
        await tab.locator("#play").click();
        await tab.waitForFunction(
          () => document.querySelector<HTMLMediaElement>("#player")?.ended,
        );
        const hits = () =>
          Object.fromEntries(
            Object.keys(expected).map((name) => [
              name,
              find().filter((r) => r.name === name).length,
            ]),
          );
        await expect.poll(hits).toEqual(expected);
        await tab.evaluate(() =>
          Reflect.get(window, "insightflare").setAnalyticsConsent(
            "analytics",
            "denied",
          ),
        );
        await tab.locator("#internal").click();
        expect(await invoke("revoked")).toEqual([false, false, false]);
        expect(hits()).toEqual(expected);
        expect(find()).toHaveLength(
          Object.values(expected).reduce((n, value) => n + value, 0),
        );
        await expect.poll(() => submitStatuses.length).toBe(requests.length);
        expect(submitStatuses.every((status) => status === 204)).toBe(true);
        expect(errors).toEqual([]);
        expect(requests.every((post) => post.referer === undefined)).toBe(true);
        expect(JSON.stringify(find())).not.toMatch(
          /privateCanary|e2e-batch-two-private/,
        );

        // A new grant accepts a new interaction without replaying denied ones.
        expect(
          await tab.evaluate(() => {
            const sdk = Reflect.get(window, "insightflare");
            sdk.setAnalyticsConsent("analytics", "granted");
            return sdk.reportSiteSearch({
              executionKey: "new-grant",
              searchKey: "docs",
              resultCount: 0,
            });
          }),
        ).toBe(true);
        await expect.poll(hits).toEqual({ ...expected, "#site_search": 2 });
        await expect.poll(() => submitStatuses.length).toBe(requests.length);
        expect(submitStatuses.every((status) => status === 204)).toBe(true);
        expect(find()).toHaveLength(
          Object.values(expected).reduce((n, value) => n + value, 1),
        );
        expect(
          find().find((r) => r.name === "#site_search")?.properties,
        ).toMatchObject({ state: "no_results", resultCount: 0 });
      } finally {
        await context.close();
      }
      for (const [name, count] of Object.entries({
        ...expected,
        "#site_search": 2,
      })) {
        const eventTarget =
          (name.startsWith("#") ? "system:" : "custom:") + name;
        await expect
          .poll(
            async () => {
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
                    eventTargets: [eventTarget],
                    dimensions: [
                      {
                        id: "source",
                        field: { kind: "event", field: "source" },
                      },
                    ],
                    measures: [
                      { id: "count", operation: "count", entity: "event" },
                    ],
                  },
                },
              );
              expect(response.status()).toBe(200);
              const { data } = (await response.json()) as {
                data: { rows: Array<{ measures: { count: number } }> };
              };
              return data.rows.reduce((n, r) => n + r.measures.count, 0);
            },
            { message: eventTarget + " persists to D1" },
          )
          .toBe(count);
      }

      const reportURL = origin + "/en/app/" + username + "/batch-two-on/events";
      const linkActivityButton = page.getByRole("button", {
        name: "Link activity",
        exact: true,
      });
      const formKey = "system:#form_field";
      const verifyAndCloseReport = async (key: string, metric: string) => {
        await expect
          .poll(() => new URL(page.url()).searchParams.get("detail"))
          .toBe(key);
        await expect(
          page.getByText(metric, { exact: true }).first(),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Back to Events", exact: true })
          .click();
        await expect
          .poll(() => new URL(page.url()).searchParams.get("detail"))
          .toBeNull();
        // This real control is disabled until Events hydration completes.
        await expect(linkActivityButton).toBeEnabled();
      };
      const verifyReport = async (
        key: string,
        label: string,
        metric: string,
        open: () => Promise<unknown>,
      ) => {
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
          open(),
        ]);
        expect(response.status(), label + " private report").toBe(200);
        if (key === formKey) {
          const report = (await response.json()) as {
            formFieldReport?: { observed: number };
          };
          expect(report.formFieldReport?.observed).toBe(1);
        }
        await verifyAndCloseReport(key, metric);
      };

      // Check a real direct link (including close without a history entry),
      // then exercise the report anchors on that same hydrated document. A
      // cold reload per anchor launches the whole Vite module graph again.
      await verifyReport(formKey, "Form fields", "Field summaries", () =>
        page.goto(reportURL + "?" + new URLSearchParams({ detail: formKey })),
      );
      for (const [label, key, metric] of [
        ["Site search", "system:#site_search", "Without results"],
        ["Media playback", "system:#media_start", "Milestones reached"],
        ["Form fields", formKey, "Field summaries"],
      ] as const) {
        const link = page.getByRole("link", { name: label, exact: true });
        await expect(link).toHaveAttribute(
          "href",
          new RegExp("detail=" + key.replace("#", "%23")),
        );
        if (key === formKey) {
          // The cold link above already verified this exact private HTTP
          // payload. A warm re-open uses React Query's successful cache; it
          // must show the same typed report without requiring another fetch.
          await link.click();
          await verifyAndCloseReport(key, metric);
        } else {
          await verifyReport(key, label, metric, () => link.click());
        }
      }
      await linkActivityButton.click();
      await expect(
        page.getByText("/approved-guide", { exact: true }).first(),
      ).toBeVisible();
    } finally {
      expect((await setClock(before)).status).toBe(200);
    }
  });
}

export { projectedFeatureSettings as batchTwoSizeFixture };

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { expect, type Response, test } from "@playwright/test";

import type { InsightFlareV7Client } from "../../src/tracker/client";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const path = "/e2e-batch-three-private";
const sourceEvent = "if:analytics:batch-three-fixture";
const privateCanary = "fixtureCanaryNeverCollect";
const remoteSettings = (key: string) => ({
  mediaKeys: [key],
  mediaTypes: ["video"],
  milestones: [],
  reportPause: false,
});
const projectedFeatureSettings = {
  cmp: { provider: "explicit", category: "analytics", timeoutMs: 1000 },
  fileSelection: { rules: [{ key: "attachment", sizeBucket: true }] },
  networkConnectivity: { coarseHints: false, debounceMs: 250 },
  printTracking: { contentKeys: ["invoice"], recordClose: true },
  pwa: true,
  youtube: remoteSettings("youtube_demo"),
  vimeo: remoteSettings("vimeo_demo"),
  customDom: {
    maxPerMinute: 10,
    rules: [
      {
        source: sourceEvent,
        target: "batch_three_example",
        fields: [{ from: "finished", to: "finished", type: "boolean" }],
        fixed: { via: "fixture" },
      },
    ],
  },
};
const expected = {
  "#file_select": 1,
  "#network_change": 1,
  "#print": 2,
  "#pwa_install_prompt": 2,
  "#media_start": 2,
  "#media_end": 2,
  batch_three_example: 1,
};

type WireRow = {
  name: string;
  context: unknown;
  properties: Record<string, unknown>;
};
function pageFixture(site: string) {
  return (
    '<!doctype html><meta charset="utf-8"><script src="/script.js?siteId=' +
    encodeURIComponent(site) +
    '"></script>' +
    '<label>Attachment <input type="file" data-insightflare-file-input="attachment"></label>' +
    '<iframe id="youtube-fixture" title="Local adapter stub for YouTube" src="/e2e-batch-three-player-stub"></iframe>' +
    '<iframe id="vimeo-fixture" title="Local adapter stub for Vimeo" src="/e2e-batch-three-player-stub"></iframe>'
  );
}

export function registerTrackerExpansionBatchThree(x: E2eContext) {
  test("third batch browser signals and explicit local adapters reach D1", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(160_000);
    if (!baseURL) throw Error("local E2E URL required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("not local");
    const username = "batch-three-owner";
    const password = "fixture-batch-three-only";
    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const before = clock.payload?.data?.nowMs;
    if (before === undefined) throw Error("missing fixture clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    // A path (not a Playwright in-memory payload) uses Chromium's native CDP
    // file selection and gives the SDK a trusted browser change event.
    const temp = await mkdtemp(
      nodePath.join(os.tmpdir(), "if-e2e-third-batch-"),
    );
    const file = nodePath.join(temp, privateCanary + "-document.txt");
    try {
      await writeFile(file, privateCanary + "-content", "utf-8");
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
          name: "batch-three-on",
          domain: "batch-three-on.example.test",
          publicEnabled: false,
          publicSlug: "batch-three-on",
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
        "[SDK batch three script bytes]",
        JSON.stringify({ on: bytes(onBytes), off: bytes(offBytes) }),
      );
      expect(onBytes.length).toBeGreaterThan(offBytes.length);
      const enabled =
        on
          .headers()
          ["x-insightflare-sdk"]?.split("; features=")[1]
          ?.split(",") ?? [];
      for (const key of Object.keys(projectedFeatureSettings))
        expect(enabled).toContain(key);
      const disabled =
        off
          .headers()
          ["x-insightflare-sdk"]?.split("; features=")[1]
          ?.split(",") ?? [];
      for (const key of Object.keys(projectedFeatureSettings))
        expect(disabled).not.toContain(key);
      const context = await browser.newContext({ serviceWorkers: "block" });
      try {
        const tab = await context.newPage();
        const submitted: {
          referrer: string | undefined;
          records: WireRow[];
        }[] = [];
        const statuses: number[] = [];
        const errors: string[] = [];
        const outside: string[] = [];
        tab.on("pageerror", (error) => errors.push(error.message));
        tab.on("response", (r) => {
          const u = new URL(r.url());
          if (u.origin === origin && u.pathname === "/submit")
            statuses.push(r.status());
        });
        await context.route("**/*", async (r) => {
          const req = r.request();
          const u = new URL(req.url());
          if (u.origin !== origin) {
            outside.push(u.protocol + "//" + u.host);
            return r.abort();
          }
          if (u.pathname === "/e2e-batch-three-player-stub")
            return r.fulfill({
              contentType: "text/html",
              body: "<!doctype html><p>Local adapter stub",
            });
          if (u.pathname === path)
            return r.fulfill({
              contentType: "text/html",
              body: pageFixture(siteId),
            });
          if (u.pathname === "/submit") {
            submitted.push({
              referrer: (await req.allHeaders()).referer,
              records: (req.postDataJSON() as { records: WireRow[] }).records,
            });
          }
          return r.continue();
        });
        await tab.goto(
          origin + path + "?token=" + privateCanary + "#" + privateCanary,
        );
        const invoke = (marker: string) =>
          tab.evaluate(
            ({ source, marker }) => {
              const sdk = Reflect.get(
                window,
                "insightflare",
              ) as InsightFlareV7Client;
              const prompt = { ignore: marker };
              const shown = sdk.reportPwaPrompt?.(prompt, "shown");
              const dismissed = sdk.reportPwaPrompt?.(prompt, "dismissed");
              const duplicate = sdk.reportPwaPrompt?.(prompt, "accepted");
              const open = sdk.reportPrintDialog?.("dialog_opened", "invoice");
              const close = sdk.reportPrintDialog?.("dialog_closed", "invoice");
              const fire = new CustomEvent(source, {
                detail: { finished: true, token: marker, notes: marker },
              });
              window.dispatchEvent(fire);
              window.dispatchEvent(fire); // A repeated object is one observation.
              const y =
                document.querySelector<HTMLIFrameElement>("#youtube-fixture")!;
              const v =
                document.querySelector<HTMLIFrameElement>("#vimeo-fixture")!;
              const unrelated = sdk.observeYouTubePlayer?.(y, "unconfigured");
              const yt = sdk.observeYouTubePlayer?.(y, "youtube_demo");
              const vm = sdk.observeVimeoPlayer?.(v, "vimeo_demo");
              for (const observer of [yt, vm]) {
                observer?.observe({
                  kind: "playing",
                  position: 0,
                  duration: 8,
                });
                observer?.observe({ kind: "ended", position: 8, duration: 8 });
                observer?.destroy();
              }
              return {
                shown,
                dismissed,
                duplicate,
                open,
                close,
                unrelated: !!unrelated,
                yt: !!yt,
                vm: !!vm,
              };
            },
            { source: sourceEvent, marker },
          );

        await tab.getByLabel("Attachment").setInputFiles(file);
        const blocked = {
          shown: false,
          dismissed: false,
          duplicate: false,
          open: false,
          close: false,
          unrelated: false,
          yt: false,
          vm: false,
        };
        expect(await invoke(privateCanary)).toEqual(blocked);
        expect(submitted).toHaveLength(0);
        await tab.getByLabel("Attachment").setInputFiles([]);
        await tab.evaluate(() => {
          const sdk = Reflect.get(
            window,
            "insightflare",
          ) as InsightFlareV7Client;
          sdk.setAnalyticsConsent?.("analytics", "granted");
          document.querySelector("input")!.addEventListener("change", (ev) => {
            document.documentElement.dataset.fileChangeTrusted = String(
              ev.isTrusted,
            );
          });
          for (const state of ["offline", "online"])
            addEventListener(state, (ev) => {
              document.documentElement.dataset[state + "Trusted"] = String(
                ev.isTrusted,
              );
            });
        });
        await tab.getByLabel("Attachment").setInputFiles(file);
        await expect(tab.locator("html")).toHaveAttribute(
          "data-file-change-trusted",
          "true",
        );
        expect(await invoke(privateCanary)).toEqual({
          ...blocked,
          shown: true,
          dismissed: true,
          open: true,
          close: true,
          yt: true,
          vm: true,
        });

        const find = () => submitted.flatMap((request) => request.records);
        const histogram = () =>
          Object.fromEntries(
            [...new Set(find().map((row) => row.name))].map((name) => [
              name,
              find().filter((row) => row.name === name).length,
            ]),
          );
        const total = Object.values(expected).reduce((n, v) => n + v, 0);
        // Wait for the direct POST responses before emulating a connectivity loss.
        await expect.poll(() => statuses.length).toBe(total - 1);
        expect(statuses.every((status) => status === 204)).toBe(true);
        expect(find().filter((row) => row.name === "#network_change")).toEqual(
          [],
        );

        // Chromium's context-level emulation changes navigator.onLine and
        // delivers trusted browser events, rather than dispatching JS events.
        // Direct/offline with no queue is intentionally not a submitted fact.
        await context.setOffline(true);
        await expect(tab.locator("html")).toHaveAttribute(
          "data-offline-trusted",
          "true",
        );
        await tab.waitForFunction(() => navigator.onLine === false);
        await tab.waitForTimeout(500); // Real interval greater than the 250 ms debounce.
        await context.setOffline(false);
        await expect(tab.locator("html")).toHaveAttribute(
          "data-online-trusted",
          "true",
        );
        await tab.waitForFunction(() => navigator.onLine === true);

        await expect.poll(histogram).toEqual(expected);
        await expect.poll(() => statuses.length).toBe(total);
        expect(statuses.every((status) => status === 204)).toBe(true);
        expect(
          find().find((row) => row.name === "#file_select")?.properties,
        ).toEqual({
          inputKey: "attachment",
          count: 1,
          category: "document",
          sizeBucket: "under_100kb",
        });
        expect(
          find()
            .filter((row) => row.name === "#print")
            .map((row) => row.properties),
        ).toEqual(
          expect.arrayContaining([
            { action: "dialog_opened", method: "app", contentKey: "invoice" },
            { action: "dialog_closed", method: "app", contentKey: "invoice" },
          ]),
        );
        expect(
          find()
            .filter((row) => row.name === "#pwa_install_prompt")
            .map((row) => row.properties),
        ).toEqual(
          expect.arrayContaining([
            { source: "app", outcome: "shown" },
            { source: "app", outcome: "dismissed" },
          ]),
        );
        expect(
          find().find((row) => row.name === "#network_change")?.properties,
        ).toMatchObject({
          state: "online",
          previous: "offline",
          offlineDurationMs: expect.any(Number),
        });
        expect(
          find().find((row) => row.name === "batch_three_example")?.properties,
        ).toEqual({
          finished: true,
          via: "fixture",
        });
        for (const name of ["#media_start", "#media_end"]) {
          expect(
            find()
              .filter((row) => row.name === name)
              .map((row) => row.properties.provider)
              .sort(),
          ).toEqual(["vimeo", "youtube"]);
        }
        expect(submitted.every((post) => post.referrer === undefined)).toBe(
          true,
        );
        expect(JSON.stringify(find())).not.toMatch(
          new RegExp(privateCanary + "|e2e-batch-three-private"),
        );
        expect(outside).toEqual([]);
        expect(errors).toEqual([]);

        await tab.evaluate(() => {
          const sdk = Reflect.get(
            window,
            "insightflare",
          ) as InsightFlareV7Client;
          sdk.setAnalyticsConsent?.("analytics", "denied");
        });
        await tab.getByLabel("Attachment").setInputFiles([]);
        await tab.getByLabel("Attachment").setInputFiles(file);
        expect(await invoke(privateCanary)).toEqual(blocked);
        expect(histogram()).toEqual(expected);
      } finally {
        await context.close();
      }
      for (const [name, count] of Object.entries(expected)) {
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
      // Verify the two explicit provider stubs remain separate at the persisted
      // field-value boundary. This is not a live vendor player acceptance test.
      const valuesPath =
        "/api/private/event-type-field-values?" +
        new URLSearchParams({
          siteId,
          eventKey: "system:#media_start",
          from: String(Date.now() - 600_000),
          to: String(Date.now() + 600_000),
          timeZone: "UTC",
          fieldPath: "/provider",
          fieldValueType: "string",
        });
      const values = await apiRequest<{
        items: Array<{ value: string; events: number }>;
      }>(page, "GET", valuesPath);
      expect(values.status).toBe(200);
      expect(
        values.payload.data?.items
          .map(({ value, events }) => [value, events])
          .sort(),
      ).toEqual([
        ["vimeo", 1],
        ["youtube", 1],
      ]);
      // Drive the actual private Events page and use the report's own field
      // queries, not only the generic Explore counts above. Text and exact
      // projected rows must agree with the known source of each observation.
      const reportPage =
        origin + "/en/app/" + username + "/batch-three-on/events";
      const reports = [
        [
          "pwa",
          "PWA lifecycle",
          "system:#pwa_install_prompt",
          "/outcome",
          [
            { value: "dismissed", events: 1 },
            { value: "shown", events: 1 },
          ],
          ["Dismissed (declared)", "Shown"],
        ],
        [
          "print",
          "Print dialogs",
          "system:#print",
          "/action",
          [
            { value: "dialog_closed", events: 1 },
            { value: "dialog_opened", events: 1 },
          ],
          ["Closed", "Opened"],
        ],
        [
          "network",
          "Network changes",
          "system:#network_change",
          "/state",
          [{ value: "online", events: 1 }],
          ["Recovery observed"],
        ],
        [
          "files",
          "File selections",
          "system:#file_select",
          "/category",
          [{ value: "document", events: 1 }],
          ["Document"],
        ],
      ] as const;
      const responseKey = (eventKey: string, fieldPath: string) =>
        JSON.stringify([eventKey, fieldPath]);
      const responses = new Map<string, Response>();
      const observeResponse = (response: Response) => {
        const url = new URL(response.url());
        const eventKey = url.searchParams.get("eventKey");
        const fieldPath = url.searchParams.get("fieldPath");
        if (
          url.origin === origin &&
          url.pathname === "/api/private/event-type-field-values" &&
          url.searchParams.get("siteId") === siteId &&
          eventKey &&
          fieldPath &&
          !url.searchParams.has("eventName")
        )
          responses.set(responseKey(eventKey, fieldPath), response);
      };
      const linkActivity = page.getByRole("button", {
        name: "Link activity",
        exact: true,
      });
      const verifyReport = async (
        [
          kind,
          label,
          key,
          fieldPath,
          projected,
          visible,
        ]: (typeof reports)[number],
        open: () => Promise<unknown>,
      ) => {
        await open();
        await expect
          .poll(() => new URL(page.url()).searchParams.get("detail"))
          .toBe(key);
        // Observe the UI's actual typed response, retaining it when a report
        // is reopened from React Query cache instead of demanding a new GET.
        const responseId = responseKey(key, fieldPath);
        await expect
          .poll(() => responses.get(responseId)?.status(), {
            timeout: 25_000,
            message: label + " typed private field values",
          })
          .toBe(200);
        const body = (await responses.get(responseId)!.json()) as {
          data: { items: Array<{ value: string; events: number }> };
        };
        expect(
          body.data.items
            .map(({ value, events }) => ({ value, events }))
            .sort((a, b) => a.value.localeCompare(b.value)),
        ).toEqual(projected);
        const panel = page.locator('[data-observation-report="' + kind + '"]');
        await expect(panel).toBeVisible();
        for (const name of visible) {
          const row = panel.locator("li").filter({
            has: page.getByText(name, { exact: true }),
          });
          await expect(row.getByText("1", { exact: true })).toBeVisible();
        }
        if (kind === "pwa") {
          // This fixture calls a local app prompt adapter. It did not show a
          // platform-native installation prompt, install, or launch a PWA.
          for (const title of [
            "Installation evidence",
            "Independent launch modes",
          ]) {
            const noEvidence = panel.locator("section").filter({
              has: page.getByRole("heading", { name: title, exact: true }),
            });
            await expect(
              noEvidence.getByText("No values were captured."),
            ).toBeVisible();
          }
        }
        await expect(panel.getByText(new RegExp(privateCanary))).toHaveCount(0);
        await page
          .getByRole("button", { name: "Back to Events", exact: true })
          .click();
        await expect
          .poll(() => new URL(page.url()).searchParams.get("detail"))
          .toBeNull();
        // The overview control enables only after client hydration.
        await expect(linkActivity).toBeEnabled();
      };
      page.on("response", observeResponse);
      try {
        // Exercise a cold Print dialogs deep link once, then click all four
        // real anchors on the same hydrated document. Repeated dev-mode
        // module graphs otherwise compete with the private data requests.
        const print = reports[1];
        await verifyReport(print, () =>
          page.goto(
            reportPage + "?" + new URLSearchParams({ detail: print[2] }),
          ),
        );
        for (const entry of reports) {
          const [, label, key] = entry;
          const link = page.getByRole("link", { name: label, exact: true });
          await expect(link).toHaveAttribute(
            "href",
            new RegExp("detail=" + key.replace("#", "%23")),
          );
          await verifyReport(entry, () => link.click());
        }
      } finally {
        page.off("response", observeResponse);
      }
    } finally {
      try {
        await rm(temp, { recursive: true, force: true });
      } finally {
        expect((await setClock(before)).status).toBe(200);
      }
    }
  });
}

export { projectedFeatureSettings as batchThreeSizeFixture };

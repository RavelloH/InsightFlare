import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { expect, test } from "@playwright/test";

import type { EventRecordDetailData } from "../../src/lib/dashboard-api/contract/types/events";
import type { SiteTrackingConfig } from "../../src/lib/site-settings";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const title =
  "strict outbound URL hook keeps only approved targets in Chromium and D1";
const referrer = "/fixture-outbound-previous-private";
const source = "/fixture-outbound-source-private";
const canary = "outboundFixtureNeverStore";
const alpha = "https://alpha.example.test";
const beta = "https://beta.example.test";
const secret = "?fixture=" + canary + "#" + canary;
const approved = [
  alpha + "/entry",
  alpha + "/alias",
  alpha + "/null-result",
  alpha + "/cross-origin",
  alpha + "/added-query",
  beta + "/destination",
];
const cases = {
  alpha: alpha + "/entry",
  beta: beta + "/destination",
  nullResult: alpha + "/null-result",
  crossOrigin: alpha + "/cross-origin",
  addedQuery: alpha + "/added-query",
  wrongPair: beta + "/entry",
  privateLink: alpha + "/entry",
  synthetic: alpha + "/entry",
};
const expected = [
  { url: alpha + "/alias", domain: "alpha.example.test" },
  { url: beta + "/destination", domain: "beta.example.test" },
];
type WireEvent = {
  recordId: string;
  name: string;
  context: Record<string, unknown>;
  identity: Record<string, unknown>;
  properties: { url: string; domain: string };
};

function fixture(siteId: string, strict: boolean) {
  return `<!doctype html><meta charset="utf-8">
    <script>
      window.hookInputs = [];
      window.activations = [];
      window.insightflareOptions = ${
        strict
          ? `{
        transformUrl(url,{type}) {
          window.hookInputs.push([type,url.href]);
          if (url.pathname === "/entry") return "/alias";
          if (url.pathname === "/null-result") return null;
          if (url.pathname === "/cross-origin") return "${beta}/destination";
          if (url.pathname === "/added-query") return "/alias?blocked=${canary}";
          return url;
        },
        beforeSend(row) {
          row.properties.url = "${alpha}/not-approved-before-send";
          row.context.referrerUrl = "https://not-approved.example.test/";
          return row;
        },
      }`
          : "{}"
      };
    </script>
    <script src="/script.js?siteId=${encodeURIComponent(siteId)}"></script>
    ${Object.entries(cases)
      .map(
        ([key, target]) =>
          `<a id="${key}" href="${target + secret}" ${key === "privateLink" ? "data-insightflare-private" : ""}>${key}</a>`,
      )
      .join("<br>")}
    <script>document.querySelectorAll("a").forEach(a =>
      a.addEventListener("click", e => {
        window.activations.push([a.id, e.isTrusted]);
        e.preventDefault();
      }));
    </script>`;
}

function persistedOutbound(siteId: string) {
  const storage = process.env.INSIGHTFLARE_E2E_PERSISTENCE_PATH;
  if (!storage) throw new Error("Missing isolated E2E storage");
  const withinE2e = relative(resolve(".tmp/e2e"), resolve(storage));
  if (!/^[^/\\]+[/\\]state$/.test(withinE2e) || withinE2e.startsWith(".."))
    throw new Error("Expected an isolated E2E fixture database");
  const directory = join(storage, "v3", "d1", "miniflare-D1DatabaseObject");
  const matches = readdirSync(directory).filter((name) =>
    /^[0-9a-f]{64}\.sqlite$/.test(name),
  );
  expect(matches, "E2E uses exactly one D1 database").toHaveLength(1);
  const db = new DatabaseSync(join(directory, matches[0]), { readOnly: true });
  try {
    return db
      .prepare(
        `
      SELECT e.event_id, e.event_name_id, e.source, e.visit_id, e.properties_json
      FROM events e JOIN site_identities s ON s.site_pk = e.site_pk
      WHERE s.site_id = ?
      ORDER BY e.event_id
    `,
      )
      .all(siteId)
      .map((row) => ({
        ...row,
        properties_json: JSON.parse(String(row.properties_json)),
      }));
  } finally {
    db.close();
  }
}

export function registerTrackerOutboundUrlHook(x: E2eContext) {
  test(title, async ({ page, browser, baseURL }) => {
    test.setTimeout(105_000);
    if (!baseURL) throw new Error("E2E origin is required");
    const { origin, hostname } = new URL(baseURL);
    if (hostname !== "127.0.0.1") throw new Error("Expected local E2E origin");
    const before = (
      await x.e2eControlRequest<{ nowMs: number }>(page, "GET", "clock")
    ).payload?.data?.nowMs;
    if (before === undefined) throw new Error("Missing fixture clock");
    const clock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const now = Date.now();
    const username = "outbound-url-hook-owner";
    const password = "e2e-outbound-url-hook";
    const endpoint = "/api/private/admin/site-config";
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
      const ids: string[] = [];
      for (const kind of ["strict", "legacy"]) {
        const slug = "outbound-url-hook-" + kind;
        const site = await apiRequest<{ id: string }>(
          page,
          "POST",
          "/api/private/admin/sites",
          {
            teamId: user.payload.data!.team.id,
            name: slug,
            domain: slug + ".example.test",
            publicEnabled: false,
            publicSlug: slug,
          },
        );
        expect(site.status).toBe(200);
        ids.push(site.payload.data!.id);
      }
      await signIn(page, username, password);
      const [strict, legacy] = ids;
      const readSettings = (siteId: string) =>
        apiRequest<SiteTrackingConfig>(
          page,
          "GET",
          endpoint + "?siteId=" + encodeURIComponent(siteId),
        );
      expect(
        (await readSettings(legacy)).payload.data?.autoTrackOutboundLinks,
      ).toBe(false);
      const getScript = async (siteId: string) => {
        const response = await page.request.get(
          "/script.js?siteId=" + encodeURIComponent(siteId),
        );
        expect(response.status()).toBe(200);
        return response.text();
      };
      expect(await getScript(legacy)).not.toContain(TRACKER_FRAGMENTS.outbound);
      async function save(siteId: string, useHook: boolean) {
        const saved = await apiRequest(page, "POST", endpoint, {
          siteId,
          config: {
            trackingStrength: "strong",
            domainWhitelist: [hostname],
            pageUrlHookEnabled: useHook,
            trackQueryParams: true,
            trackHash: true,
            botProtectionEnabled: false,
            autoTrackOutboundLinks: true,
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
              ...(useHook ? { outboundUrlHookTargets: approved } : {}),
            },
          },
        });
        expect(saved.status).toBe(200);
        const read = await readSettings(siteId);
        expect(read.status).toBe(200);
        expect(read.payload.data?.autoTrackOutboundLinks).toBe(true);
        expect(
          read.payload.data?.trackerFeatures?.outboundUrlHookTargets,
        ).toEqual(useHook ? approved : undefined);
      }
      await save(strict, true);
      await save(legacy, false);
      const rejected = await apiRequest(page, "POST", endpoint, {
        siteId: strict,
        config: {
          trackerFeatures: {
            ...(await readSettings(strict)).payload.data?.trackerFeatures,
            outboundUrlHookTargets: [approved[0] + secret],
          },
        },
      });
      expect(rejected.status).toBe(422);
      const strictScript = await getScript(strict);
      expect(strictScript).toContain(TRACKER_FRAGMENTS.outboundUrlHook);
      expect(strictScript).not.toContain(TRACKER_FRAGMENTS.outbound);
      const legacyScript = await getScript(legacy);
      expect(legacyScript).toContain(TRACKER_FRAGMENTS.outbound);
      expect(legacyScript).not.toContain(TRACKER_FRAGMENTS.outboundUrlHook);
      expect(legacyScript).not.toContain(alpha);

      async function browse(siteId: string, useHook: boolean) {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          const tab = await context.newPage();
          const requests: { referrer?: string; rows: WireEvent[] }[] = [];
          const statuses: number[] = [];
          const outside: string[] = [];
          const errors: string[] = [];
          tab.on("pageerror", (error) => errors.push(error.message));
          tab.on("response", (res) => {
            if (res.url() === origin + "/submit") statuses.push(res.status());
          });
          await context.route("**/*", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin !== origin) {
              outside.push(url.origin);
              return route.abort();
            }
            if (url.pathname === referrer)
              return route.fulfill({
                contentType: "text/html",
                body: `<a id="start" href="${source + secret}">Start</a>`,
              });
            if (url.pathname === source)
              return route.fulfill({
                contentType: "text/html",
                body: fixture(siteId, useHook),
              });
            if (url.pathname === "/submit") {
              const payload = request.postDataJSON() as {
                siteId: string;
                records: WireEvent[];
              };
              expect(payload.siteId).toBe(siteId);
              requests.push({
                referrer: (await request.allHeaders()).referer,
                rows: payload.records,
              });
            }
            return route.continue();
          });

          await tab.goto(origin + referrer + secret);
          await tab.locator("#start").click();
          await expect(tab).toHaveURL(origin + source + secret);
          expect(await tab.evaluate(() => document.referrer)).toContain(
            referrer,
          );
          const ids = useHook
            ? [
                "nullResult",
                "crossOrigin",
                "addedQuery",
                "wrongPair",
                "privateLink",
                "alpha",
                "beta",
              ]
            : ["alpha"];
          if (useHook) await tab.locator("#synthetic").dispatchEvent("click");
          for (const id of ids) await tab.locator("#" + id).click();
          await expect.poll(() => statuses.length).toBe(useHook ? 2 : 1);
          expect(statuses.every((status) => status === 204)).toBe(true);
          expect(errors).toEqual([]);
          expect(outside).toEqual([]);
          const activations = await tab.evaluate(
            () =>
              (window as unknown as { activations: [string, boolean][] })
                .activations,
          );
          const hookInputs = await tab.evaluate(
            () =>
              (window as unknown as { hookInputs: [string, string][] })
                .hookInputs,
          );
          expect(activations).toEqual(
            useHook
              ? [["synthetic", false], ...ids.map((id) => [id, true])]
              : [["alpha", true]],
          );
          expect(hookInputs).toEqual(
            useHook
              ? [
                  ["outbound", alpha + "/null-result"],
                  ["outbound", alpha + "/cross-origin"],
                  ["outbound", alpha + "/added-query"],
                  ["outbound", alpha + "/entry"],
                  ["outbound", beta + "/destination"],
                ]
              : [],
          );
          const rows = requests
            .flatMap(({ rows }) => rows)
            .sort((a, b) => a.properties.url.localeCompare(b.properties.url));
          expect(rows.map((row) => row.name)).toEqual(
            useHook
              ? ["#outbound_click", "#outbound_click"]
              : ["#outbound_click"],
          );
          if (useHook) {
            expect(rows.map((row) => row.properties)).toEqual(expected);
            expect(
              requests.every((request) => request.referrer === undefined),
            ).toBe(true);
            for (const row of rows) {
              expect(row.context).toEqual({
                hostname,
                pathname: "/__insightflare_path_withheld__",
              });
              expect(row.identity).toEqual({ kind: "standalone" });
            }
            expect(JSON.stringify(rows)).not.toMatch(
              new RegExp(
                [source, referrer, canary, "not-approved", "/entry"].join("|"),
              ),
            );
          } else {
            expect(rows[0].properties).toEqual({
              url: cases.alpha + secret,
              domain: "alpha.example.test",
            });
          }
          return rows;
        } finally {
          await context.close();
        }
      }

      for (const [siteId, useHook] of [
        [strict, true],
        [legacy, false],
      ] as const) {
        const wire = await browse(siteId, useHook);
        const expectedRows = wire
          .map((row) => ({
            event_id: row.recordId,
            event_name_id: -100,
            source: "browser",
            visit_id: null,
            properties_json: row.properties,
          }))
          .sort((a, b) => a.event_id.localeCompare(b.event_id));
        await expect
          .poll(
            async () => {
              await x.flushSite(page, siteId);
              return persistedOutbound(siteId);
            },
            {
              message:
                (useHook ? "strict" : "legacy") + " typed outbound facts in D1",
            },
          )
          .toEqual(expectedRows);
        if (useHook) {
          for (const row of wire) {
            const query = new URLSearchParams({
              siteId,
              eventId: row.recordId,
              from: String(now - 300_000),
              to: String(now + 300_000),
              timeZone: "UTC",
            });
            const detail = await apiRequest<EventRecordDetailData["data"]>(
              page,
              "GET",
              "/api/private/event-record-detail?" + query,
            );
            expect(detail.status).toBe(200);
            expect(detail.payload.data?.eventData).toEqual(row.properties);
            expect(detail.payload.data?.context.pathname).toBe("");
            expect(JSON.stringify(detail.payload.data)).not.toMatch(
              new RegExp(
                [source, referrer, canary, "not-approved", "/entry"].join("|"),
              ),
            );
          }
        }
      }
    } finally {
      expect((await clock(before)).status).toBe(200);
    }
  });
}

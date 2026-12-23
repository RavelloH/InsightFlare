import { expect, type Page, test } from "@playwright/test";

import { pluginPatch } from "../../src/test/plugins";
import { apiRequest, siteQueryPathForWindow } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const start = "/e2e-path-alias/start";
const next = "/e2e-path-alias/next";
const rawBlocked = "/e2e-path-alias/raw-blocked";
const mapsToBlocked = "/e2e-path-alias/maps-to-blocked";
const blockedTarget = "/e2e-path-alias/blocked-target";
const groupA = "/e2e-path-alias/group-a";
const groupB = "/e2e-path-alias/group-b";
const numericSource = "/e2e-path-alias/products/{id}";
const numericStart = "/e2e-path-alias/products/271828";
const numericPeer = "/e2e-path-alias/products/314159";
const numericA = "/e2e-path-alias/products/:id";
const numericB = "/e2e-path-alias/inventory/:id";

type WireRecord = {
  kind: string;
  recordId: string;
  name?: string;
  previousVisitId?: string;
  visitId?: string;
  context: { pathname: string };
  identity?: { visitId?: string };
};
type EventFact = {
  event: {
    eventId: string;
    visitId: string;
    sessionId: string;
    eventName: string;
  };
  context: { visitId: string; pathname: string };
};

const fixture = (siteId: string) =>
  '<!doctype html><meta charset="utf-8">' +
  '<button id="capture">Capture visit</button><button id="route">Change route</button>' +
  '<script src="/script.js?siteId=' +
  encodeURIComponent(siteId) +
  '"></script>' +
  "<script>" +
  "const api = window.insightflare;" +
  'document.querySelector("#capture").onclick = () => { api.page(); api.track("path_alias_fixture", {phase:"initial"}); };' +
  'document.querySelector("#route").onclick = () => { history.pushState({}, "", ' +
  JSON.stringify(next) +
  '); api.track("path_alias_fixture", {phase:"route"}); };' +
  "</script>";

function waitForWire(tab: Page, origin: string, kind: string, path: string) {
  return tab
    .waitForResponse((response) => {
      const request = response.request();
      if (request.url() !== origin + "/submit" || request.method() !== "POST")
        return false;
      const body = request.postDataJSON() as { records?: WireRecord[] };
      return (
        body.records?.some(
          (r) => r.kind === kind && r.context.pathname === path,
        ) === true
      );
    })
    .then((response) => {
      expect(response.status()).toBe(204);
      const body = response.request().postDataJSON() as {
        records: WireRecord[];
      };
      const row = body.records.find(
        (r) => r.kind === kind && r.context.pathname === path,
      );
      if (!row) throw Error("Missing captured SDK record");
      return row;
    });
}

export function registerTrackerF0ExactAliases(x: E2eContext) {
  test("exact path aliases preserve privacy, Visit identity and legacy collection", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(220_000);
    if (!baseURL) throw Error("local E2E URL required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("The fixture must only contact the local E2E Worker");
    await page
      .context()
      .route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
          ? route.continue()
          : route.abort("blockedbyclient"),
      );
    const readClock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(readClock.status).toBe(200);
    const priorClock = readClock.payload?.data?.nowMs;
    if (priorClock === undefined) throw Error("missing E2E clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const proofWindow = Date.now();
    const configEndpoint = "/api/private/admin/site-config";
    try {
      expect((await setClock(proofWindow)).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const username = "path-alias-e2e-owner",
        password = "path-alias-e2e-only";
      const user = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: username + "@example.test",
          name: username,
          password,
          username,
          systemRole: "user",
          teamName: username,
          teamSlug: username,
        },
      );
      expect(user.status).toBe(200);
      const sites: string[] = [];
      for (const slug of ["path-alias-a", "path-alias-b", "path-alias-off"]) {
        const created = await apiRequest<{ id: string }>(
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
        expect(created.status).toBe(200);
        sites.push(created.payload.data!.id);
      }
      const [siteA, siteB, siteOff] = sites;
      await signIn(page, username, password);
      for (const siteId of sites) {
        const setup = await apiRequest(page, "POST", configEndpoint, {
          siteId,
          config: {
            trackingStrength: "strong",
            domainWhitelist: [hostname],
            botProtectionEnabled: false,
            trackQueryParams: false,
            trackHash: false,
            pathBlacklist: siteId === siteA ? [rawBlocked, blockedTarget] : [],
            plugins: pluginPatch({
              outbound: false,
              vitals: false,
              visitor: true,
              hints: false,
              pageview: false,
              spa: true,
              lifecycle: false,
              click: false,
              form: false,
              debug: false,
              deferred: false,
              queue: false,
            }),
          },
        });
        expect(setup.status).toBe(200);
      }

      const pathsA = [
        { from: start, to: groupA },
        { from: rawBlocked, to: groupA },
        { from: mapsToBlocked, to: blockedTarget },
      ];
      const numericRulesA = [{ from: numericSource, to: numericA }];
      const savedText = [...pathsA, ...numericRulesA]
        .map(({ from, to }) => from + " | " + to)
        .join("\n");
      await page.goto(
        origin + "/en/app/" + username + "/path-alias-a/settings?section=rules",
      );
      const openRules = () =>
        page.getByRole("button", { name: /^Path grouping/ }).click();
      await openRules();
      const editor = page.getByRole("textbox", {
        name: "Rules",
        exact: true,
      });
      await editor.fill(savedText);
      const sample = page.getByRole("textbox", {
        name: "Try a path",
        exact: true,
      });
      await sample.fill(start);
      await expect(
        page.locator("output").filter({ hasText: groupA }),
      ).toBeVisible();
      await sample.fill(numericStart);
      await expect(
        page.locator("output").filter({ hasText: numericA }),
      ).toHaveText(numericA);
      await sample.fill(mapsToBlocked);
      await expect(
        page.getByText("This path is blocked and won't be recorded.", {
          exact: true,
        }),
      ).toBeVisible();
      const [saved] = await Promise.all([
        page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === configEndpoint &&
            r.request().method() === "POST",
        ),
        page.getByRole("button", { name: "Save Changes", exact: true }).click(),
      ]);
      expect(saved.status()).toBe(200);
      expect(saved.request().postDataJSON()).toEqual({
        siteId: siteA,
        config: {
          ingestPathRules: {
            pathAliases: pathsA,
            numericPathRules: numericRulesA,
          },
        },
      });
      expect(
        (
          await apiRequest(page, "POST", configEndpoint, {
            siteId: siteB,
            config: {
              ingestPathRules: {
                pathAliases: [{ from: start, to: groupB }],
                numericPathRules: [{ from: numericSource, to: numericB }],
              },
            },
          })
        ).status,
      ).toBe(200);
      await expect(
        page.getByRole("button", { name: "Save Changes", exact: true }),
      ).toHaveCount(0);
      await page.reload();
      await openRules();
      await expect(editor).toHaveValue(savedText);
      await sample.fill(numericPeer);
      await expect(
        page.locator("output").filter({ hasText: numericA }),
      ).toHaveText(numericA);

      const endpoint = (siteId: string, name: string) =>
        siteQueryPathForWindow(
          siteId,
          name,
          proofWindow - 60000,
          Date.now() + 60000,
        );
      const readEvent = async (siteId: string, eventId: string) => {
        const result = await apiRequest<EventFact>(
          page,
          "GET",
          endpoint(siteId, "event-record-detail") +
            "&eventId=" +
            encodeURIComponent(eventId),
        );
        expect(result.status).toBe(200);
        return result.payload.data ?? null;
      };
      const readPaths = async (siteId: string) => {
        const response = await apiRequest<{
          items: { pathname: string; views: number }[];
        }>(page, "GET", endpoint(siteId, "pages") + "&details=1&limit=50");
        expect(response.status).toBe(200);
        return Object.fromEntries(
          (response.payload.data?.items ?? []).map((row) => [
            row.pathname,
            row.views,
          ]),
        );
      };

      async function collect(
        siteId: string,
        path: string,
        route = false,
        afterScript?: () => Promise<void>,
      ) {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          await context.route("**/*", async (p) => {
            const u = new URL(p.request().url());
            if (u.origin !== origin) return p.abort("blockedbyclient");
            if (
              u.pathname === path &&
              p.request().resourceType() === "document"
            )
              return p.fulfill({
                contentType: "text/html",
                body: fixture(siteId),
              });
            await p.continue();
          });
          const tab = await context.newPage();
          const script = tab.waitForResponse((r) =>
            r.url().startsWith(origin + "/script.js?"),
          );
          await tab.goto(origin + path);
          const scriptResult = await script;
          expect(scriptResult.status()).toBe(200);
          expect(await scriptResult.headerValue("x-insightflare-sdk")).toMatch(
            /^7(?:;|$)/,
          );
          expect(await scriptResult.text()).not.toMatch(
            /ingestPathRules|numericPathRules|e2e-path-alias/,
          );
          await afterScript?.();
          const [pv, event] = await Promise.all([
            waitForWire(tab, origin, "pageview", path),
            waitForWire(tab, origin, "event", path),
            tab.getByRole("button", { name: "Capture visit" }).click(),
          ]);
          expect(event.identity?.visitId).toBe(pv.visitId);
          if (!route)
            return { pv, event, nextVisit: undefined, nextEvent: undefined };
          const [nextVisit, nextEvent] = await Promise.all([
            waitForWire(tab, origin, "pageview", next),
            waitForWire(tab, origin, "event", next),
            tab.getByRole("button", { name: "Change route" }).click(),
          ]);
          expect(nextVisit.previousVisitId).toBe(pv.visitId);
          expect(nextVisit.visitId).not.toBe(pv.visitId);
          expect(nextEvent.identity?.visitId).toBe(nextVisit.visitId);
          return { pv, event, nextVisit, nextEvent };
        } finally {
          await context.close();
        }
      }

      const a = await collect(siteA, start, true);
      const b = await collect(siteB, start);
      const unconfigured = await collect(siteOff, start);
      const raw = await collect(siteA, rawBlocked);
      const transformed = await collect(siteA, mapsToBlocked);
      for (const siteId of sites) await x.flushSite(page, siteId);
      await expect
        .poll(() => readPaths(siteA))
        .toEqual({ [groupA]: 1, [next]: 1 });
      await expect.poll(() => readPaths(siteB)).toEqual({ [groupB]: 1 });
      await expect.poll(() => readPaths(siteOff)).toEqual({ [start]: 1 });
      const [fa, fb, fc, fn] = await Promise.all([
        readEvent(siteA, a.event.recordId),
        readEvent(siteB, b.event.recordId),
        readEvent(siteOff, unconfigured.event.recordId),
        readEvent(siteA, a.nextEvent!.recordId),
      ]);
      for (const [fact, row, pv, expectedPath] of [
        [fa, a.event, a.pv, groupA],
        [fb, b.event, b.pv, groupB],
        [fc, unconfigured.event, unconfigured.pv, start],
        [fn, a.nextEvent!, a.nextVisit!, next],
      ] as const) {
        expect(fact).toMatchObject({
          event: {
            eventId: row.recordId,
            visitId: pv.visitId,
            eventName: "path_alias_fixture",
          },
          context: { visitId: pv.visitId, pathname: expectedPath },
        });
      }
      expect(await readEvent(siteA, raw.event.recordId)).toBeNull();
      expect(await readEvent(siteA, transformed.event.recordId)).toBeNull();
      expect(fa?.event.sessionId).toBeTruthy();
      expect(fn?.event.sessionId).toBe(fa?.event.sessionId);
      // Lifecycle is off and only one route was sent: the first accepted Visit
      // must be finalized, not left active due to its changed pathname.
      const prior = await x.e2eControlRequest<{
        visits: { total: number; byStatus: Record<string, number> };
      }>(page, "GET", "ingest/status?siteId=" + encodeURIComponent(siteA));
      expect(prior.status).toBe(200);
      expect(prior.payload).toMatchObject({
        visits: { total: 2, byStatus: { complete: 1, open: 1 } },
      });

      const source = await page.request.post(
        "/api/private/explore?siteId=" + encodeURIComponent(siteA),
        {
          headers: { origin },
          data: {
            timeRange: {
              kind: "absolute",
              from: new Date(proofWindow - 60000).toISOString(),
              to: new Date(Date.now() + 60000).toISOString(),
              timeZone: "UTC",
            },
            source: "event",
            eventTargets: ["custom:path_alias_fixture"],
            dimensions: [
              { id: "source", field: { kind: "event", field: "source" } },
            ],
            measures: [{ id: "count", entity: "event", operation: "count" }],
          },
        },
      );
      expect(source.status()).toBe(200);
      expect((await source.json()).data.rows).toEqual([
        expect.objectContaining({
          dimensions: { source: { kind: "value", value: "browser" } },
          measures: { count: 2 },
        }),
      ]);

      // The v7 script endpoint still issues the normal site token accepted by
      // /collect. Assert the same source path remains unaliased on that route.
      const collectLegacy = (path: string) =>
        page.evaluate(
          async ({ siteId, hostname, path }) => {
            const refresh = await fetch(
              "/script.js?siteId=" +
                encodeURIComponent(siteId) +
                "&if_refresh=1",
            );
            const collectToken = refresh.headers.get(
              "x-insightflare-collect-token",
            );
            if (!collectToken) throw Error("missing collector token");
            const visitId = crypto.randomUUID(),
              eventId = crypto.randomUUID();
            const common = {
              collectToken,
              siteId,
              visitId,
              timestamp: Date.now(),
              hostname,
              pathname: path,
            };
            const send = (payload: unknown) =>
              fetch("/collect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
              }).then((r) => r.status);
            return {
              eventId,
              visitId,
              statuses: [
                await send({ ...common, kind: "pageview" }),
                await send({
                  ...common,
                  kind: "custom_event",
                  eventId,
                  eventName: "path_alias_legacy",
                  eventData: { source: "legacy" },
                }),
              ],
            };
          },
          { siteId: siteA, hostname, path },
        );
      const legacy = await collectLegacy(start);
      expect(legacy.statuses).toEqual([204, 204]);
      await expect
        .poll(async () => {
          await x.flushSite(page, siteA);
          return readEvent(siteA, legacy.eventId);
        })
        .toMatchObject({
          event: { visitId: legacy.visitId },
          context: { pathname: start },
        });
      expect(await readPaths(siteA)).toEqual({
        [groupA]: 1,
        [next]: 1,
        [start]: 1,
      });

      const numericOne = await collect(siteA, numericStart);
      const numericTwo = await collect(siteA, numericPeer);
      const differentSite = await collect(siteB, numericStart);
      const disabled = await collect(siteOff, numericStart);
      for (const siteId of sites) await x.flushSite(page, siteId);
      expect(numericOne.pv.visitId).toBeTruthy();
      expect(numericTwo.pv.visitId).toBeTruthy();
      expect(numericTwo.pv.visitId).not.toBe(numericOne.pv.visitId);
      await expect
        .poll(() => readPaths(siteA))
        .toEqual({
          [groupA]: 1,
          [next]: 1,
          [start]: 1,
          [numericA]: 2,
        });
      await expect
        .poll(() => readPaths(siteB))
        .toEqual({ [groupB]: 1, [numericB]: 1 });
      await expect
        .poll(() => readPaths(siteOff))
        .toEqual({ [start]: 1, [numericStart]: 1 });
      for (const [siteId, capture, original, grouped] of [
        [siteA, numericOne, numericStart, numericA],
        [siteA, numericTwo, numericPeer, numericA],
        [siteB, differentSite, numericStart, numericB],
        [siteOff, disabled, numericStart, numericStart],
      ] as const) {
        expect(capture.pv.context.pathname).toBe(original);
        expect(capture.event.context.pathname).toBe(original);
        expect(await readEvent(siteId, capture.event.recordId)).toMatchObject({
          event: {
            eventId: capture.event.recordId,
            visitId: capture.pv.visitId,
            eventName: "path_alias_fixture",
          },
          context: { visitId: capture.pv.visitId, pathname: grouped },
        });
      }

      const legacyNumeric = await collectLegacy(numericStart);
      expect(legacyNumeric.statuses).toEqual([204, 204]);
      await expect
        .poll(async () => {
          await x.flushSite(page, siteA);
          return readEvent(siteA, legacyNumeric.eventId);
        })
        .toMatchObject({
          event: { visitId: legacyNumeric.visitId },
          context: { pathname: numericStart },
        });
      const beforePolicyChange = {
        [groupA]: 1,
        [next]: 1,
        [start]: 1,
        [numericA]: 2,
        [numericStart]: 1,
      };
      expect(await readPaths(siteA)).toEqual(beforePolicyChange);
      // A browser already loaded the official SDK; the new site policy governs
      // the next ordinary capture without requiring that page to reload.
      const afterPolicyChange = await collect(
        siteA,
        numericPeer,
        false,
        async () => {
          const save = await apiRequest(page, "POST", configEndpoint, {
            siteId: siteA,
            config: { pathBlacklist: [rawBlocked, blockedTarget, numericA] },
          });
          expect(save.status).toBe(200);
        },
      );
      await x.flushSite(page, siteA);
      expect(
        await readEvent(siteA, afterPolicyChange.event.recordId),
      ).toBeNull();
      expect(await readPaths(siteA)).toEqual(beforePolicyChange);
    } finally {
      expect((await setClock(priorClock)).status).toBe(200);
    }
  });
}

import { expect, type Page, test } from "@playwright/test";

import { pluginPatch } from "../../src/test/plugins";
import { apiRequest, siteQueryPathForWindow } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const capturePath = "/e2e-event-projection/allowed";
const privatePath = "/e2e-event-projection/private";
const source = "ordinary_action_fixture";
const target = "ordinary_first_fixture";
const secondTarget = "ordinary_second_fixture";
const discarded = "unpublished_fixture_input";

type WireRecord = {
  kind: string;
  recordId: string;
  name?: string;
  visitId?: string;
  properties?: Record<string, unknown>;
  identity?: { kind: string; visitId?: string };
};
type EventDetail = {
  event: {
    eventId: string;
    eventName: string;
    visitId: string | null;
    sessionId: string;
    visitorId: string;
  };
  eventData: Record<string, unknown>;
};
const settingsPath = "/api/private/admin/site-config";
const projection = (destination: string) => ({
  rules: [
    {
      from: source,
      to: destination,
      fields: [
        {
          from: "plan",
          to: "tier",
          values: [{ from: "pro", to: "allowed_paid" }],
        },
      ],
    },
  ],
});

function waitForRecord(tab: Page, origin: string, kind: string) {
  return tab
    .waitForResponse((response) => {
      const request = response.request();
      if (request.url() !== origin + "/submit" || request.method() !== "POST")
        return false;
      const body = request.postDataJSON() as { records?: WireRecord[] };
      return (
        body.records?.some(
          (row) =>
            row.kind === kind && (kind !== "event" || row.name === source),
        ) === true
      );
    })
    .then((response) => {
      expect(response.status()).toBe(204);
      const { records } = response.request().postDataJSON() as {
        records: WireRecord[];
      };
      const record = records.find(
        (row) => row.kind === kind && (kind !== "event" || row.name === source),
      );
      if (!record) throw new Error("Missing the expected SDK fixture record");
      return record;
    });
}

export function registerTrackerF0EventProjection(x: E2eContext) {
  test("ordinary event projection preserves linked browser facts after settings edits", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(160_000);
    if (!baseURL) throw new Error("Missing local E2E URL");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw new Error("The fixture only accepts the local E2E Worker");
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
    const previous = readClock.payload?.data?.nowMs;
    if (previous === undefined) throw new Error("Missing local E2E clock");
    const start = Date.now();
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    try {
      expect((await setClock(start)).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const username = "ordinary-projection-e2e",
        password = "local-projection-only";
      const newOwner = await apiRequest<{ team: { id: string } }>(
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
      expect(newOwner.status).toBe(200);
      const addSite = async (slug: string) => {
        const res = await apiRequest<{ id: string }>(
          page,
          "POST",
          "/api/private/admin/sites",
          {
            teamId: newOwner.payload.data!.team.id,
            name: slug,
            domain: slug + ".example.test",
            publicEnabled: false,
            publicSlug: slug,
          },
        );
        expect(res.status).toBe(200);
        return res.payload.data!.id;
      };
      const on = await addSite("ordinary-projection-on"),
        off = await addSite("ordinary-projection-off"),
        standalone = await addSite("ordinary-projection-standalone");
      await signIn(page, username, password);
      const save = (siteId: string, config: Record<string, unknown>) =>
        apiRequest(page, "POST", settingsPath, { siteId, config });
      for (const siteId of [on, off, standalone]) {
        const result = await save(siteId, {
          trackingStrength: "strong",
          botProtectionEnabled: false,
          domainWhitelist: [hostname],
          ...(siteId === on
            ? {
                pathBlacklist: [privatePath],
                ingestEventRules: projection(target),
              }
            : {}),
          plugins: pluginPatch({
            visitor: siteId !== standalone,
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
        });
        expect(result.status).toBe(200);
      }
      // Real SiteConfig bridge validator uses the effective settings, not a mock document.
      const collision = await save(on, {
        plugins: pluginPatch({
          dataLayer: {
            maxPerMinute: 10,
            rules: [{ source: "ordinary_data_layer", target, fields: [] }],
          },
        }),
      });
      expect(collision.status).toBe(422);

      async function collect(
        siteId: string,
        path = capturePath,
        linked = true,
      ) {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          await context.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort("blockedbyclient");
            if (
              url.pathname === path &&
              route.request().resourceType() === "document"
            ) {
              return route.fulfill({
                contentType: "text/html",
                body:
                  '<!doctype html><button>Record fixture</button><script src="/script.js?siteId=' +
                  encodeURIComponent(siteId) +
                  '"></script><script>document.querySelector("button").onclick=()=>{const h=window.insightflare;' +
                  (linked ? "h.page();" : "") +
                  "h.track(" +
                  JSON.stringify(source) +
                  "," +
                  JSON.stringify({ plan: "pro", memo: discarded }) +
                  ");};</script>",
              });
            }
            return route.continue();
          });
          const tab = await context.newPage();
          const script = tab.waitForResponse((response) =>
            response.url().startsWith(origin + "/script.js?"),
          );
          await tab.goto(origin + path);
          const delivered = await script;
          expect(await delivered.headerValue("x-insightflare-sdk")).toMatch(
            /^7(?:;|$)/,
          );
          expect(await delivered.text()).not.toMatch(
            /ingestEventRules|ordinary_first_fixture|ordinary_second_fixture/,
          );
          if (!linked) {
            const [event] = await Promise.all([
              waitForRecord(tab, origin, "event"),
              tab.getByRole("button", { name: "Record fixture" }).click(),
            ]);
            expect(event.identity).toEqual({ kind: "standalone" });
            expect(event.properties).toEqual({ plan: "pro", memo: discarded });
            return event;
          }
          const [visit, event] = await Promise.all([
            waitForRecord(tab, origin, "pageview"),
            waitForRecord(tab, origin, "event"),
            tab.getByRole("button", { name: "Record fixture" }).click(),
          ]);
          expect(event.identity).toEqual({
            kind: "visit",
            visitId: visit.visitId,
          });
          expect(event.properties).toEqual({ plan: "pro", memo: discarded });
          return event;
        } finally {
          await context.close();
        }
      }

      const read = async (siteId: string, row: WireRecord) => {
        const res = await apiRequest<EventDetail>(
          page,
          "GET",
          siteQueryPathForWindow(
            siteId,
            "event-record-detail",
            start - 60_000,
            Date.now() + 60_000,
          ) +
            "&eventId=" +
            encodeURIComponent(row.recordId),
        );
        expect(res.status).toBe(200);
        return res.payload.data ?? null;
      };
      const replay = (siteId: string, row: WireRecord) =>
        page.evaluate(
          async ({ id, record }) => {
            const reply = await fetch(
              "/script.js?siteId=" + encodeURIComponent(id) + "&if_refresh=1",
            );
            const collectToken = reply.headers.get(
              "x-insightflare-collect-token",
            );
            if (!collectToken) throw new Error("Missing local collector token");
            const response = await fetch("/submit", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                version: 1,
                siteId: id,
                collectToken,
                records: [record],
              }),
            });
            return { status: response.status, body: await response.text() };
          },
          { id: siteId, record: row },
        );
      const accepted = await collect(on),
        defaultRecord = await collect(off),
        blocked = await collect(on, privatePath);
      await x.flushSite(page, on);
      await x.flushSite(page, off);
      const expected = {
        event: {
          eventId: accepted.recordId,
          eventName: target,
          visitId: accepted.identity!.visitId,
        },
        eventData: { tier: "allowed_paid" },
      };
      await expect.poll(() => read(on, accepted)).toMatchObject(expected);
      expect((await read(on, accepted))?.eventData).toEqual({
        tier: "allowed_paid",
      });
      expect(await read(off, defaultRecord)).toMatchObject({
        event: { eventName: source },
        eventData: { plan: "pro", memo: discarded },
      });
      expect(await read(on, blocked)).toBeNull();

      expect(
        (await save(on, { ingestEventRules: projection(secondTarget) })).status,
      ).toBe(200);
      expect(await replay(on, accepted)).toEqual({ status: 204, body: "" });
      const later = await collect(on);
      await x.flushSite(page, on);
      expect(await read(on, accepted)).toMatchObject(expected);
      expect(await read(on, later)).toMatchObject({
        event: { eventName: secondTarget },
        eventData: { tier: "allowed_paid" },
      });

      expect((await save(on, { ingestEventRules: { rules: [] } })).status).toBe(
        200,
      );
      expect(await replay(on, accepted)).toEqual({ status: 204, body: "" });
      await x.flushSite(page, on);
      expect(await read(on, accepted)).toMatchObject(expected);

      const oldStandalone = await collect(standalone, capturePath, false);
      await x.flushSite(page, standalone);
      const independent = { visitId: null, sessionId: "", visitorId: "" };
      const originalStandalone = {
        event: {
          ...independent,
          eventId: oldStandalone.recordId,
          eventName: source,
        },
        eventData: { plan: "pro", memo: discarded },
      };
      expect(await read(standalone, oldStandalone)).toMatchObject(
        originalStandalone,
      );

      // The rule now applies to the same source that already had a fact before opt-in.
      expect(
        (await save(standalone, { ingestEventRules: projection(target) }))
          .status,
      ).toBe(200);
      expect(await replay(standalone, oldStandalone)).toEqual({
        status: 204,
        body: "",
      });
      const projectedStandalone = await collect(standalone, capturePath, false);
      await x.flushSite(page, standalone);
      expect(await read(standalone, oldStandalone)).toMatchObject(
        originalStandalone,
      );
      const projected = {
        event: {
          ...independent,
          eventId: projectedStandalone.recordId,
          eventName: target,
        },
        eventData: { tier: "allowed_paid" },
      };
      expect(await read(standalone, projectedStandalone)).toMatchObject(
        projected,
      );

      expect(
        (await save(standalone, { ingestEventRules: projection(secondTarget) }))
          .status,
      ).toBe(200);
      expect(await replay(standalone, projectedStandalone)).toEqual({
        status: 204,
        body: "",
      });
      const freshStandalone = await collect(standalone, capturePath, false);
      await x.flushSite(page, standalone);
      expect(await read(standalone, projectedStandalone)).toMatchObject(
        projected,
      );
      expect(await read(standalone, freshStandalone)).toMatchObject({
        event: { ...independent, eventName: secondTarget },
        eventData: { tier: "allowed_paid" },
      });

      expect(
        (await save(standalone, { ingestEventRules: { rules: [] } })).status,
      ).toBe(200);
      expect(await replay(standalone, projectedStandalone)).toEqual({
        status: 204,
        body: "",
      });
      await x.flushSite(page, standalone);
      expect(await read(standalone, projectedStandalone)).toMatchObject(
        projected,
      );
    } finally {
      expect((await setClock(previous)).status).toBe(200);
    }
  });
}

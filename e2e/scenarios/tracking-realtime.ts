import { type Browser, expect, type Page, test } from "@playwright/test";

import { apiRequest, siteQueryPathForWindow } from "../support/api";
import { signIn, waitForCollectResponse } from "../support/browser";
import type {
  DashboardPage,
  E2eContext,
  EventType,
} from "../support/flow-context";

export function registerTrackingRealtimeScenarios(context: E2eContext) {
  const {
    adminPassword,
    browserNowMs,
    flushSite,
    readSiteOverview,
    saveManifest,
    seed,
    siteQueryPath,
    testSiteURL,
  } = context;
  const { ownerA: ownerAPassword } = context.passwords;

  test("10. real browser tracking reaches the DO and persists pageviews and events", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    expect(siteA).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const trackingConfig = await apiRequest<Record<string, unknown>>(
      page,
      "POST",
      "/api/private/admin/site-config",
      {
        config: { domainWhitelist: ["127.0.0.1"] },
        siteId: siteA?.id || "",
      },
    );
    expect(trackingConfig.status).toBe(200);

    const collectPayloads: Array<{ kind?: string; pathname?: string }> = [];
    page.on("request", (request) => {
      if (!request.url().endsWith("/collect") || request.method() !== "POST")
        return;
      try {
        collectPayloads.push(
          JSON.parse(request.postData() || "{}") as {
            kind?: string;
            pathname?: string;
          },
        );
      } catch {
        // The request itself remains the authoritative browser-side evidence.
      }
    });
    await page.context().clearCookies();
    const initialCollect = waitForCollectResponse(page, {
      kind: "pageview",
      pathname: "/",
    });
    await page.goto(
      `${testSiteURL}/?siteId=${encodeURIComponent(siteA?.id || "")}`,
      {
        waitUntil: "domcontentloaded",
      },
    );
    expect((await initialCollect).status()).toBe(204);
    await expect(page.locator("#signup")).toBeVisible();
    const signupCollect = waitForCollectResponse(page, {
      kind: "custom_event",
      pathname: "/",
    });
    await page.locator("#signup").click();
    expect((await signupCollect).status()).toBe(204);
    const spaCollect = waitForCollectResponse(page, {
      kind: "pageview",
      pathname: "/spa/checkout",
    });
    await page.locator("#spa-route").click();
    await expect(page).toHaveURL(/\/spa\/checkout\?siteId=/);
    expect((await spaCollect).status()).toBe(204);
    const productCollect = waitForCollectResponse(page, {
      kind: "pageview",
      pathname: "/product",
    });
    await page.locator("#product-link").click();
    await expect(page).toHaveURL(/\/product\?siteId=/);
    expect((await productCollect).status()).toBe(204);
    await expect
      .poll(
        () =>
          collectPayloads.filter((entry) => entry.kind === "pageview").length,
      )
      .toBeGreaterThanOrEqual(3);
    expect(collectPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "custom_event", pathname: "/" }),
        expect.objectContaining({
          kind: "pageview",
          pathname: "/spa/checkout",
        }),
        expect.objectContaining({ kind: "pageview", pathname: "/product" }),
      ]),
    );

    await signIn(page, "admin", adminPassword);
    await flushSite(page, siteA?.id || "");
    // The system-performance endpoint now reports AE invocation diagnostics,
    // not site visits/events. Verify persisted tracking via site aggregates.
    const persisted = await readSiteOverview(page, siteA?.id || "");
    expect(persisted.views).toBeGreaterThanOrEqual(3);
    const eventTypes = await apiRequest<{ items: EventType[] }>(
      page,
      "GET",
      siteQueryPath(siteA?.id || "", "event-types"),
      undefined,
      "no-store",
    );
    expect(eventTypes.status).toBe(200);
    expect(eventTypes.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "signup_clicked", views: 1 }),
      ]),
    );

    const pageviews = collectPayloads
      .filter(
        (entry): entry is { kind: "pageview"; pathname: string } =>
          entry.kind === "pageview" && typeof entry.pathname === "string",
      )
      .map((entry) => entry.pathname);
    const customEvents = collectPayloads
      .filter(
        (entry): entry is { kind: "custom_event"; pathname: string } =>
          entry.kind === "custom_event" && typeof entry.pathname === "string",
      )
      .map((entry) => ({
        eventName: "signup_clicked",
        pathname: entry.pathname,
      }));
    expect(pageviews).toEqual(["/", "/spa/checkout", "/product"]);
    expect(customEvents).toEqual([
      { eventName: "signup_clicked", pathname: "/" },
    ]);
    seed.tracker = {
      siteA: {
        customEvents,
        overview: { views: pageviews.length },
        pageviews,
      },
    };
    await saveManifest();
  });

  test("10b. identify preserves a visitor and reset isolates the next account", async ({
    browser,
    page,
  }: {
    browser: Browser;
    page: Page;
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    expect(siteA).toBeDefined();

    const aliceId = `e2e-alice-${context.runId}`;
    const bobId = `e2e-bob-${context.runId}`;
    const identityPath = "/identity";
    let aliceVisitorId = "";
    let bobVisitorId = "";
    const identityContext = await browser.newContext();
    const identityPage = await identityContext.newPage();
    const collectPayloads: Array<{
      exitReason?: string;
      kind?: string;
      referrerUrl?: string;
      userId?: string;
      userName?: string;
      visitorId?: string;
      pathname?: string;
    }> = [];
    identityPage.on("request", (request) => {
      if (!request.url().endsWith("/collect") || request.method() !== "POST")
        return;
      try {
        collectPayloads.push(
          JSON.parse(
            request.postData() || "{}",
          ) as (typeof collectPayloads)[number],
        );
      } catch {
        // The response assertions below remain the authoritative evidence.
      }
    });

    try {
      const initialCollect = waitForCollectResponse(identityPage, {
        kind: "pageview",
        pathname: identityPath,
      });
      await identityPage.goto(
        `${testSiteURL}${identityPath}?siteId=${encodeURIComponent(siteA?.id || "")}`,
        { waitUntil: "domcontentloaded" },
      );
      expect((await initialCollect).status()).toBe(204);
      const initialPageview = collectPayloads.find(
        (payload) => payload.kind === "pageview",
      );
      expect(initialPageview?.userId).toBeUndefined();
      expect(initialPageview?.userName).toBeUndefined();
      expect(
        collectPayloads.filter((payload) => payload.kind === "identify"),
      ).toHaveLength(0);

      const aliceIdentify = waitForCollectResponse(identityPage, {
        kind: "identify",
        pathname: identityPath,
      });
      await identityPage.evaluate(
        ({ userId }) =>
          (
            window as Window & {
              insightflare?: {
                identify: (id: string, options?: { name?: string }) => void;
              };
            }
          ).insightflare?.identify(userId, { name: "Alice" }),
        { userId: aliceId },
      );
      expect((await aliceIdentify).status()).toBe(204);
      aliceVisitorId = initialPageview?.visitorId || "";
      expect(aliceVisitorId).toBeTruthy();
      expect(collectPayloads.at(-1)).toMatchObject({
        kind: "identify",
        userId: aliceId,
        userName: "Alice",
        visitorId: aliceVisitorId,
      });

      const resetLeave = waitForCollectResponse(identityPage, {
        kind: "leave",
        pathname: identityPath,
      });
      const resetPageview = waitForCollectResponse(identityPage, {
        kind: "pageview",
        pathname: identityPath,
      });
      await identityPage.evaluate(() => {
        (
          window as Window & {
            insightflare?: { reset: () => void };
          }
        ).insightflare?.reset();
      });
      expect((await resetLeave).status()).toBe(204);
      expect((await resetPageview).status()).toBe(204);
      const resetLeavePayload = collectPayloads.find(
        (payload) =>
          payload.kind === "leave" && payload.exitReason === "identity_reset",
      );
      const resetPageviewPayload = collectPayloads.find(
        (payload, index) =>
          index > 0 &&
          payload.kind === "pageview" &&
          payload.visitorId !== aliceVisitorId,
      );
      expect(resetLeavePayload).toMatchObject({
        exitReason: "identity_reset",
        userId: aliceId,
        userName: "Alice",
        visitorId: aliceVisitorId,
      });
      expect(resetPageviewPayload).toMatchObject({
        referrerUrl: "",
        visitorId: expect.any(String),
      });
      expect(resetPageviewPayload?.userId).toBeUndefined();
      expect(resetPageviewPayload?.userName).toBeUndefined();
      expect(resetPageviewPayload?.visitorId).not.toBe(aliceVisitorId);

      const bobIdentify = waitForCollectResponse(identityPage, {
        kind: "identify",
        pathname: identityPath,
      });
      await identityPage.evaluate(
        ({ userId }) =>
          (
            window as Window & {
              insightflare?: {
                identify: (id: string, options?: { name?: string }) => void;
              };
            }
          ).insightflare?.identify(userId, { name: "Bob" }),
        { userId: bobId },
      );
      expect((await bobIdentify).status()).toBe(204);
      bobVisitorId = resetPageviewPayload?.visitorId || "";
      expect(collectPayloads.at(-1)).toMatchObject({
        kind: "identify",
        userId: bobId,
        userName: "Bob",
        visitorId: bobVisitorId,
      });
      expect(bobVisitorId).not.toBe(aliceVisitorId);
    } finally {
      await identityContext.close();
    }

    await signIn(page, "owner-a", ownerAPassword);
    await flushSite(page, siteA?.id || "");
    const queryToMs = browserNowMs() + 1;
    const queryFromMs = queryToMs - 24 * 60 * 60 * 1000;

    const aliceVisitors = await apiRequest<{
      items: Array<{ userId: string; userName: string; visitorId: string }>;
    }>(
      page,
      "GET",
      `${siteQueryPathForWindow(siteA?.id || "", "visitors", queryFromMs, queryToMs)}&search=${encodeURIComponent(aliceId)}`,
      undefined,
      "no-store",
    );
    expect(aliceVisitors.status).toBe(200);
    expect(aliceVisitors.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: aliceId,
          userName: "Alice",
          visitorId: aliceVisitorId,
        }),
      ]),
    );

    const bobSessions = await apiRequest<{
      items: Array<{ userId: string; userName: string; visitorId: string }>;
    }>(
      page,
      "GET",
      `${siteQueryPathForWindow(siteA?.id || "", "sessions", queryFromMs, queryToMs)}&search=${encodeURIComponent(bobId)}`,
      undefined,
      "no-store",
    );
    expect(bobSessions.status).toBe(200);
    expect(bobSessions.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: bobId,
          userName: "Bob",
          visitorId: bobVisitorId,
        }),
      ]),
    );

    if (seed.tracker?.siteA) {
      seed.tracker.siteA.pageviews.push(identityPath);
      seed.tracker.siteA.pageviews.push(identityPath);
      seed.tracker.siteA.overview.views = seed.tracker.siteA.pageviews.length;
      await saveManifest();
    }
  });

  test("11. realtime websocket receives a visitor before the durable object flush", async ({
    browser,
    page,
  }: {
    browser: Browser;
    page: Page;
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    const expected = seed.tracker?.siteA;
    expect(siteA).toBeDefined();
    expect(expected).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const initialSnapshot = await page.evaluate(
      (siteId) =>
        new Promise<{ activeNow: number | null }>((resolve, reject) => {
          const state = window as Window & {
            __e2eRealtime?: { messages: unknown[]; socket: WebSocket };
          };
          const socket = new WebSocket(
            `${location.origin.replace(/^http/, "ws")}/api/private/realtime/ws?siteId=${encodeURIComponent(siteId)}`,
          );
          const messages: unknown[] = [];
          state.__e2eRealtime = { messages, socket };
          const timeout = window.setTimeout(() => {
            socket.close();
            reject(
              new Error("Realtime websocket did not send an initial snapshot."),
            );
          }, 10_000);
          socket.addEventListener("message", (event) => {
            const message = JSON.parse(String(event.data)) as {
              data?: { activeNow?: number | null };
              type?: string;
            };
            messages.push(message);
            if (message.type !== "snapshot") return;
            window.clearTimeout(timeout);
            resolve({ activeNow: message.data?.activeNow ?? null });
          });
          socket.addEventListener("error", () => {
            window.clearTimeout(timeout);
            reject(new Error("Realtime websocket failed to connect."));
          });
        }),
      siteA?.id || "",
    );
    expect(initialSnapshot.activeNow).toEqual(expect.any(Number));

    const visitorContext = await browser.newContext();
    try {
      const visitorPage = await visitorContext.newPage();
      const collected = waitForCollectResponse(visitorPage, {
        kind: "pageview",
        pathname: "/realtime",
      });
      await visitorPage.goto(
        `${testSiteURL}/realtime?siteId=${encodeURIComponent(siteA?.id || "")}`,
        { waitUntil: "domcontentloaded" },
      );
      expect((await collected).status()).toBe(204);

      await expect
        .poll(() =>
          page.evaluate(() => {
            const state = window as Window & {
              __e2eRealtime?: {
                messages: Array<{
                  data?: { pathname?: string };
                  type?: string;
                }>;
              };
            };
            return state.__e2eRealtime?.messages.some(
              (message) =>
                message.type === "event" &&
                message.data?.pathname === "/realtime",
            );
          }),
        )
        .toBe(true);
    } finally {
      await visitorContext.close();
    }

    await flushSite(page, siteA?.id || "");
    expected?.pageviews.push("/realtime");
    if (expected) expected.overview.views = expected.pageviews.length;
    await saveManifest();
    expect(await readSiteOverview(page, siteA?.id || "")).toMatchObject(
      expected?.overview || {},
    );
    await page.evaluate(() => {
      const state = window as Window & {
        __e2eRealtime?: { socket: WebSocket };
      };
      state.__e2eRealtime?.socket.close();
      delete state.__e2eRealtime;
    });
  });

  test("12. site analytics API and dashboard render the real tracker manifest", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    const teamA = seed.teams.teamA;
    const expected = seed.tracker?.siteA;
    expect(siteA).toBeDefined();
    expect(teamA).toBeDefined();
    expect(expected).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const overview = await readSiteOverview(page, siteA?.id || "");
    expect(overview.views).toBe(expected?.overview.views);

    const pages = await apiRequest<{ items: DashboardPage[] }>(
      page,
      "GET",
      siteQueryPath(siteA?.id || "", "pages"),
      undefined,
      "no-store",
    );
    expect(pages.status).toBe(200);
    expect(pages.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pathname: "/", views: 1 }),
        expect.objectContaining({ pathname: "/spa/checkout", views: 1 }),
        expect.objectContaining({ pathname: "/product", views: 1 }),
      ]),
    );

    const eventTypes = await apiRequest<{ items: EventType[] }>(
      page,
      "GET",
      siteQueryPath(siteA?.id || "", "event-types"),
      undefined,
      "no-store",
    );
    expect(eventTypes.status).toBe(200);
    expect(eventTypes.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "signup_clicked", views: 1 }),
      ]),
    );

    await page.goto(`/zh/app/${teamA?.slug}/e2e-site-a`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByText(String(expected?.overview.views), { exact: true }).first(),
    ).toBeVisible({ timeout: 15_000 });
    // The overview map intentionally defers its client renderer until its
    // card enters the viewport. Exercise that path before checking the map.
    await page
      .getByText("OpenStreetMap contributors", { exact: true })
      .first()
      .scrollIntoViewIfNeeded();
    await expect(page.locator('[data-geo-map-mode="flat"]')).toBeVisible({
      timeout: 15_000,
    });

    const dashboardSsr = await page.request.get(
      `/zh/app/${teamA?.slug}/e2e-site-a`,
    );
    expect(dashboardSsr.status()).toBe(200);
    const dashboardHtml = await dashboardSsr.text();
    expect(dashboardHtml).toContain(siteA?.name || "");
    expect(dashboardHtml).not.toContain(
      'aria-busy="true" aria-label="Loading"',
    );

    await page.goto(`/zh/app/${teamA?.slug}/e2e-site-a/pages`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("heading", { name: "页面分析" }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole("row", { name: "查看详情: /", exact: true }),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("13. bot and invalid collect requests do not change normal site analytics", async ({
    browser,
    page,
  }: {
    browser: Browser;
    page: Page;
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    const expected = seed.tracker?.siteA;
    expect(siteA).toBeDefined();
    expect(expected).toBeDefined();

    await signIn(page, "admin", adminPassword);
    const before = await readSiteOverview(page, siteA?.id || "");
    expect(before.views).toBe(expected?.overview.views);

    const botContext = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (compatible; Googlebot/2.1; +https://www.google.com/bot.html)",
    });
    try {
      const botPage = await botContext.newPage();
      let botCollects = 0;
      botPage.on("request", (request) => {
        if (request.url().endsWith("/collect") && request.method() === "POST") {
          botCollects += 1;
        }
      });
      await botPage.goto(
        `${testSiteURL}/?siteId=${encodeURIComponent(siteA?.id || "")}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect.poll(() => botCollects).toBeGreaterThanOrEqual(1);
    } finally {
      await botContext.close();
    }

    const customBlockConfig = await apiRequest<unknown>(
      page,
      "POST",
      "/api/private/admin/site-config",
      {
        blockingPatch: { paths: ["/e2e-custom-block"] },
        siteId: siteA?.id || "",
      },
    );
    expect(customBlockConfig.status).toBe(200);
    const collectToken = await page.evaluate(async (siteId) => {
      const script = await fetch(
        `/script.js?siteId=${encodeURIComponent(siteId)}`,
        { cache: "no-store" },
      ).then((response) => response.text());
      return script.match(/"collectToken":"([^"\\]+)"/)?.[1] || "";
    }, siteA?.id || "");
    expect(collectToken).not.toBe("");
    const customBlockedStatus = await page.evaluate(
      async ({ collectToken, siteId, timestamp }) => {
        const response = await fetch("/collect", {
          body: JSON.stringify({
            collectToken,
            hostname: "127.0.0.1",
            kind: "pageview",
            pathname: "/e2e-custom-block",
            siteId,
            timestamp,
            visitId: crypto.randomUUID(),
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });
        return response.status;
      },
      { collectToken, siteId: siteA?.id || "", timestamp: browserNowMs() },
    );
    expect(customBlockedStatus).toBe(204);
    const customBlockCleared = await apiRequest<unknown>(
      page,
      "POST",
      "/api/private/admin/site-config",
      {
        blockingPatch: { paths: [] },
        siteId: siteA?.id || "",
      },
    );
    expect(customBlockCleared.status).toBe(200);

    const invalidCollectStatus = await page.evaluate(
      async ({ siteId, timestamp }) => {
        const response = await fetch("/collect", {
          body: JSON.stringify({
            collectToken: "not-a-valid-e2e-collect-token",
            hostname: "127.0.0.1",
            kind: "pageview",
            pathname: "/invalid-token",
            siteId,
            timestamp,
            visitId: crypto.randomUUID(),
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });
        return response.status;
      },
      { siteId: siteA?.id || "", timestamp: browserNowMs() },
    );
    expect(invalidCollectStatus).toBe(204);

    await flushSite(page, siteA?.id || "");
    const after = await readSiteOverview(page, siteA?.id || "");
    expect(after).toEqual(before);
  });
}

/** Self-contained and registered last: the controlled server clock is aligned
 * with the real browser/DO clock just for this isolated site. */
export function registerOverviewPreviewScenario(context: E2eContext) {
  test("P4 isolated dashboard native realtime sharing", async ({
    page,
    browser,
  }) => {
    test.setTimeout(240_000);
    const control = process.env.INSIGHTFLARE_E2E_CONTROL_TOKEN!;
    const ctl = async (path: string, body: Record<string, unknown>) => {
      const response = await page.request.post("/__e2e__/" + path, {
        data: body,
        headers: { "x-insightflare-e2e-token": control },
      });
      expect(response.status()).toBe(200);
    };
    const clock = await page.request.get("/__e2e__/clock", {
      headers: { "x-insightflare-e2e-token": control },
    });
    expect(clock.status()).toBe(200);
    const previousClock = (await clock.json()).data.nowMs as number;
    await ctl("clock/set", { nowMs: Date.now() });
    try {
      await signIn(page, "admin", context.adminPassword);
      const owner = await apiRequest<{ team: { id: string; slug: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: "p4-native@example.test",
          name: "P4 Native",
          password: "isolated-native-password",
          systemRole: "user",
          teamName: "P4 Native Team",
          teamSlug: "p4-native-team",
          username: "p4-native",
        },
      );
      expect(owner.status).toBe(200);
      const team = owner.payload.data!.team;
      const site = await apiRequest<{ id: string; projectSlug: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "P4 Native Site",
          domain: "p4-native.example.test",
          publicEnabled: false,
        },
      );
      expect(site.status).toBe(200);
      const siteId = site.payload.data!.id;
      expect(
        (
          await apiRequest(page, "POST", "/api/private/admin/site-config", {
            siteId,
            config: { domainWhitelist: ["127.0.0.1"] },
          })
        ).status,
      ).toBe(200);
      const otherSite = await apiRequest<{ id: string; projectSlug: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "P4 Empty Site",
          domain: "p4-empty.example.test",
          publicEnabled: false,
        },
      );
      expect(otherSite.status).toBe(200);
      const otherId = otherSite.payload.data!.id;
      await signIn(page, "p4-native", "isolated-native-password");
      const ids = ["online-a", "online-b"];
      const created = await apiRequest<{ dashboard: { id: string } }>(
        page,
        "POST",
        "/api/private/dashboards",
        {
          teamId: team.id,
          name: "P4 Native Dashboard",
          visibility: "private",
          config: {
            defaults: { range: { preset: "30d" } },
            cards: ids.map((id) => ({
              id,
              title: id,
              visualization: {
                type: "metric",
                options: { trend: "sparkline" },
              },
              slots: {
                value: {
                  type: {
                    definitionId: "realtime.active-visitors",
                    shape: "scalar",
                  },
                  bindings: [
                    {
                      id: id + "-binding",
                      source: { type: "site", siteId },
                      context: { filterMode: "inherit" },
                    },
                  ],
                },
              },
            })),
            layout: {
              baseColumns: 6,
              items: ids.map((cardId) => ({ cardId, size: "bigCube" })),
            },
          },
        },
      );
      expect(created.status, JSON.stringify(created.payload)).toBe(201);
      const dashboardId = created.payload.dashboard!.id;
      const sockets: {
        siteId: string | null;
        snapshotActive: number | null;
        close: boolean;
        snapshots: number;
        pageviews: number;
      }[] = [];
      const reads: string[] = [];
      page.on("request", (request) => {
        if (/\/api\/private\/(?:overview|trend)\?/.test(request.url()))
          reads.push(request.url());
      });
      page.on("websocket", (ws) => {
        if (!ws.url().includes("/api/private/realtime/ws")) return;
        const record = {
          siteId: new URL(ws.url()).searchParams.get("siteId"),
          snapshotActive: null as number | null,
          close: false,
          snapshots: 0,
          pageviews: 0,
        };
        sockets.push(record);
        ws.on("close", () => {
          record.close = true;
        });
        ws.on("framereceived", ({ payload }) => {
          try {
            const message = JSON.parse(String(payload));
            if (message.type === "snapshot") {
              record.snapshots++;
              record.snapshotActive = message.data?.activeNow ?? null;
            }
            if (
              message.type === "event" &&
              message.data?.eventKind === "pageview"
            )
              record.pageviews++;
          } catch {
            /* heartbeat */
          }
        });
      });
      const teamPath = "/zh/app/" + team.slug;
      const dashboardPath = teamPath + "/dashboards/" + dashboardId;
      await page.goto(dashboardPath, { waitUntil: "domcontentloaded" });
      const values = ids.map((id) =>
        page
          .locator('[data-card-id="' + id + '"]')
          .locator("[data-canvas-scalar-display]"),
      );
      for (const value of values)
        await expect(value).toHaveText("0", { timeout: 20000 });
      await expect.poll(() => sockets.length).toBe(1);
      await expect.poll(() => sockets[0]?.snapshots).toBe(1);
      const visitor = await browser.newContext();
      try {
        const v = await visitor.newPage();
        const received = waitForCollectResponse(v, {
          kind: "pageview",
          pathname: "/native-dashboard",
        });
        await ctl("clock/set", { nowMs: Date.now() });
        await v.goto(
          context.testSiteURL +
            "/native-dashboard?siteId=" +
            encodeURIComponent(siteId),
          { waitUntil: "domcontentloaded" },
        );
        expect((await received).status()).toBe(204);
        for (const value of values)
          await expect(value).toHaveText("1", { timeout: 15000 });
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.snapshots).toBe(1);
        expect(sockets[0]!.pageviews).toBeGreaterThan(0);
        expect(reads).toHaveLength(0);
        // No forced D1 flush: these values were driven by the existing socket.
        const changeFilter = (value: string | null) =>
          page.evaluate((value) => {
            const url = new URL(location.href);
            if (value === null) url.searchParams.delete("filter[page.path]");
            else url.searchParams.set("filter[page.path]", value);
            history.replaceState(history.state, "", url);
            dispatchEvent(new Event("insightflare:url-state-change"));
          }, value);
        await changeFilter("/native-dashboard");
        for (const id of ids) {
          await expect(
            page
              .locator('[data-card-id="' + id + '"]')
              .getByText("团队来源不支持筛选条件", { exact: true }),
          ).toBeVisible();
        }
        for (const value of values) await expect(value).toHaveCount(0);
        expect(sockets).toHaveLength(1);
        await changeFilter(null);
        for (const value of values) await expect(value).toHaveText("1");
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.snapshots).toBe(1);
        // Leaving all card consumers must release the shared channel after
        // the existing idle grace, rather than keeping a background socket.
        await changeFilter("/native-dashboard");
        for (const value of values) await expect(value).toHaveCount(0);
        await expect
          .poll(() => sockets[0]?.close, { timeout: 40000 })
          .toBe(true);
        expect(sockets).toHaveLength(1);
        await changeFilter(null);
        for (const value of values)
          await expect(value).toHaveText("1", { timeout: 20000 });
        await expect.poll(() => sockets.length).toBe(2);
        await expect.poll(() => sockets[1]?.snapshots).toBe(1);
        expect(reads).toHaveLength(0);
        console.log(
          "P4 native realtime: two same-site cards, one socket and snapshot per active generation, filter release/reacquire, no historical reads",
        );
        // The visitor has its own tab. Exercise auto-refresh on the visible
        // dashboard, just as a user would switch back to the dashboard.
        await page.bringToFront();
        await expect
          .poll(() => page.evaluate(() => document.visibilityState), {
            timeout: 10000,
          })
          .toBe("visible");
        // The auto-refresh control must not poll history or replace a live socket.
        const refreshControl = page.locator("[data-auto-refresh]");
        // Radix retains the old menu during its exit animation. Wait for
        // actual DOM removal, not just aria-expanded=false, before reopening.
        const refreshMenu = page
          .locator('[data-slot="dropdown-menu-content"]')
          .filter({ hasText: "自动刷新" });
        const openRefreshMenu = async () => {
          await expect(refreshMenu).toHaveCount(0, { timeout: 10000 });
          await refreshControl.click({ timeout: 10000 });
          await expect(refreshControl).toHaveAttribute(
            "aria-expanded",
            "true",
            { timeout: 10000 },
          );
          await expect(refreshMenu).toBeVisible({ timeout: 10000 });
        };
        await expect(refreshControl).toHaveAttribute(
          "data-auto-refresh",
          "off",
        );
        await openRefreshMenu();
        await page
          .getByRole("menuitemradio", { name: "30 秒", exact: true })
          .click({ timeout: 10000 });
        await expect(refreshControl).toHaveAttribute("data-auto-refresh", "on");
        await expect(refreshControl.locator("svg").first()).toHaveClass(
          /animate-spin/,
        );
        await expect(refreshControl).toHaveAttribute(
          "aria-label",
          /距离下次刷新 0:2[0-9]/,
        );
        await openRefreshMenu();
        await page
          .getByRole("menuitem", { name: "立即刷新", exact: true })
          .click({ timeout: 10000 });
        await expect(refreshControl).toHaveAttribute(
          "aria-label",
          /距离下次刷新 0:(30|29)/,
        );
        for (const value of values) await expect(value).toHaveText("1");
        expect(reads).toHaveLength(0);
        expect(sockets).toHaveLength(2);
        expect(sockets[1]!.snapshots).toBe(1);
        await openRefreshMenu();
        await page
          .getByRole("menuitemradio", { name: "关闭", exact: true })
          .click({ timeout: 10000 });
        await expect(refreshControl).toHaveAttribute(
          "data-auto-refresh",
          "off",
        );
        await expect(refreshMenu).toHaveCount(0, { timeout: 10000 });
        console.log(
          "P4 auto refresh: countdown, manual refresh, live socket preserved, no historical reads",
        );

        // Navigate via rendered application links, preserving the document
        // and the already established channel. The team page is a transit
        // route, not an independent realtime consumer.
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        const sitePath = teamPath + "/" + site.payload.data!.projectSlug;
        const otherPath = teamPath + "/" + otherSite.payload.data!.projectSlug;
        const navigate = async (href: string) => {
          const link = page
            .locator('a[href="' + href + '"]')
            .filter({ visible: true })
            .first();
          await expect(link).toBeVisible({ timeout: 20000 });
          await link.click();
          await expect
            .poll(() => new URL(page.url()).pathname.replace(/\/$/, ""), {
              timeout: 20000,
            })
            .toBe(href);
          expect(await page.evaluate(() => performance.timeOrigin)).toBe(
            documentStart,
          );
        };
        await navigate(teamPath);
        await navigate(sitePath);
        await navigate(sitePath + "/realtime");
        await expect(
          page.getByRole("heading", { name: "实时", exact: true }),
        ).toBeVisible();
        expect(
          sockets.filter((socket) => socket.siteId === siteId),
        ).toHaveLength(2);
        expect(sockets[1]!.close).toBe(false);
        expect(sockets[1]!.snapshots).toBe(1);
        await navigate(otherPath + "/realtime");
        await expect
          .poll(
            () => sockets.filter((socket) => socket.siteId === otherId).length,
            { timeout: 20000 },
          )
          .toBe(1);
        const other = sockets.find((socket) => socket.siteId === otherId)!;
        await expect.poll(() => other.snapshots).toBe(1);
        expect(other.snapshotActive).toBe(0);
        await expect(
          page.getByRole("heading", { name: "实时", exact: true }),
        ).toBeVisible();
        await expect
          .poll(() => sockets[1]?.close, { timeout: 40000 })
          .toBe(true);
        expect(other.close).toBe(false);
        expect(sockets).toHaveLength(3);
        console.log(
          "P4 native navigation: same document and socket across dashboard/overview/realtime; independent empty site snapshot; old site released",
        );
      } finally {
        await visitor.close();
      }
    } finally {
      await ctl("clock/set", { nowMs: previousClock });
    }
  });

  test("P2 isolated real overview preview", async ({ page, browser }) => {
    test.setTimeout(240_000);
    const control = process.env.INSIGHTFLARE_E2E_CONTROL_TOKEN!;
    const ctl = async (path: string, body: Record<string, unknown>) => {
      const response = await page.request.post("/__e2e__/" + path, {
        data: body,
        headers: { "x-insightflare-e2e-token": control },
      });
      expect(response.status()).toBe(200);
    };
    const clock = await page.request.get("/__e2e__/clock", {
      headers: { "x-insightflare-e2e-token": control },
    });
    expect(clock.status()).toBe(200);
    const previousClock = (await clock.json()).data.nowMs as number;
    await ctl("clock/set", { nowMs: Date.now() });
    try {
      await signIn(page, "admin", context.adminPassword);
      const created = await apiRequest<{ team: { id: string; slug: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: "p2-preview@example.test",
          name: "P2 Preview",
          password: "isolated-preview-password",
          systemRole: "user",
          teamName: "P2 Preview Team",
          teamSlug: "p2-preview-team",
          username: "p2-preview",
        },
      );
      expect(created.status).toBe(200);
      const team = created.payload.data!.team;
      const site = await apiRequest<{ id: string; projectSlug: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "P2 Preview Site",
          domain: "preview.example.test",
          publicEnabled: false,
        },
      );
      expect(site.status).toBe(200);
      const id = site.payload.data!.id;
      expect(
        (
          await apiRequest(page, "POST", "/api/private/admin/site-config", {
            siteId: id,
            config: { domainWhitelist: ["127.0.0.1"] },
          })
        ).status,
      ).toBe(200);
      // This new site has no historical visits. Establish an empty rollup
      // prefix; all test traffic below goes through real collection and DO.
      const hour = Math.floor(Date.now() / 3600000) - 13;
      const quotedId = "'" + id.replaceAll("'", "''") + "'";
      await ctl("d1/execute", {
        sql:
          "INSERT OR IGNORE INTO site_identities(site_id) VALUES (" +
          quotedId +
          "); " +
          "INSERT INTO visit_hourly_aggregation_state(site_id,site_pk,aggregated_until_hour,lag_hours) SELECT site_id,site_pk," +
          hour +
          ",12 FROM site_identities WHERE site_id=" +
          quotedId +
          ";",
      });
      await signIn(page, "p2-preview", "isolated-preview-password");
      // Capture only real sockets created by the app, without replacing frames
      // or bypassing the native browser handshake.
      await page.addInitScript(() => {
        const sockets: WebSocket[] = [];
        Object.defineProperty(window, "__e2ePreviewSockets", {
          value: sockets,
        });
        const Native = window.WebSocket;
        window.WebSocket = new Proxy(Native, {
          construct(target, args) {
            const socket = Reflect.construct(target, args) as WebSocket;
            if (socket.url.includes("/api/private/realtime/ws"))
              sockets.push(socket);
            return socket;
          },
        });
      });
      const visitor = await browser.newContext();
      try {
        const v = await visitor.newPage();
        const collect = async (path: string, target = v) => {
          const received = waitForCollectResponse(target, {
            kind: "pageview",
            pathname: path,
          });
          await target.goto(
            context.testSiteURL + path + "?siteId=" + encodeURIComponent(id),
            { waitUntil: "domcontentloaded" },
          );
          const response = await received;
          expect(response.status()).toBe(204);
          return response.request().postDataJSON() as {
            visitorId: string;
          };
        };
        const first = await collect("/preview-initial");
        await context.flushSite(page, id);
        const requests: string[] = [];
        let sockets = 0;
        let socketCreatedAt = 0;
        let baselineRequestedAt = 0;
        let firstSnapshotReceivedAt = 0;
        let snapshotReceivedAt = 0,
          snapshotCount = 0,
          refreshMessages = 0;
        const pageviews = new Map<
          string,
          { visitorId: string; sessionId: string }
        >();
        page.on("request", (request) => {
          if (/\/api\/private\/(?:overview|trend)\?/.test(request.url())) {
            requests.push(request.url());
            if (
              request.url().includes("includeViewsBaseline=1") &&
              !baselineRequestedAt
            )
              baselineRequestedAt = Date.now();
          }
        });
        page.on("websocket", (ws) => {
          if (ws.url().includes("/api/private/realtime/ws")) {
            sockets++;
            if (!socketCreatedAt) socketCreatedAt = Date.now();
            ws.on("framesent", ({ payload }) => {
              if (payload === "refresh-snapshot-v1") refreshMessages++;
            });
            ws.on("framereceived", ({ payload }) => {
              try {
                const message = JSON.parse(String(payload));
                const data = message.data;
                if (message.type === "snapshot") {
                  snapshotReceivedAt = Date.now();
                  if (!firstSnapshotReceivedAt)
                    firstSnapshotReceivedAt = snapshotReceivedAt;
                  snapshotCount++;
                }
                if (message.type === "event" && data?.eventKind === "pageview")
                  pageviews.set(data.pathname, {
                    visitorId: data.visitorId,
                    sessionId: data.sessionId,
                  });
              } catch {
                /* Ignore heartbeat frames. */
              }
            });
          }
        });
        await ctl("clock/set", { nowMs: Date.now() });
        // The production and development builds share the same automatic
        // report path. No query parameter, button or environment opt-in.
        const capture = page.waitForResponse((r) =>
          r.url().includes("includeViewsBaseline=1"),
        );
        const navigationAt = Date.now();
        await page.goto(
          "/zh/app/" + team.slug + "/" + site.payload.data!.projectSlug,
          {
            waitUntil: "domcontentloaded",
          },
        );
        const response = await capture;
        const baselineResponseAt = Date.now();
        expect(response.status()).toBe(200);
        expect(response.headers()["cache-control"]).toContain("no-store");
        const payload = await response.json();
        expect(payload.data.views).toBe(1);
        expect(payload.viewsBaseline.persistedTail).toHaveLength(1);
        expect(payload.viewsBaseline.trend.length).toBeGreaterThan(0);
        expect(payload.viewsBaseline.distinct.visitorIds).toHaveLength(1);
        expect(payload.viewsBaseline.distinct.sessionIds).toHaveLength(1);
        expect(payload.viewsBaseline.distinct.singlePageSessionIndices).toEqual(
          [0],
        );
        expect(payload.viewsBaseline.dimensions).toBeDefined();
        for (const field of ["country", "deviceType"] as const) {
          expect(
            payload.viewsBaseline.dimensions[field].reduce(
              (sum: number, row: [string, number]) => sum + row[1],
              0,
            ),
          ).toBe(1);
        }
        const metrics = page.locator("[data-overview-views]");
        const assertLive = async (
          views: number,
          visitors: number,
          sessions: number,
          bounces: number,
        ) => {
          await expect(metrics).toHaveAttribute("data-overview-live", "true", {
            timeout: 30000,
          });
          await expect(metrics).toHaveAttribute(
            "data-overview-views",
            String(views),
          );
          await expect(metrics).toHaveAttribute(
            "data-overview-live-visitors",
            String(visitors),
          );
          await expect(metrics).toHaveAttribute(
            "data-overview-live-sessions",
            String(sessions),
          );
          await expect(metrics).toHaveAttribute(
            "data-overview-live-bounces",
            String(bounces),
          );
          await expect(metrics).toHaveAttribute(
            "data-overview-live-identity-trend",
            /[1-9][0-9]*/,
          );
        };
        const countBaselines = () =>
          requests.filter((x) => x.includes("includeViewsBaseline=1")).length;
        await assertLive(1, 1, 1, 1);
        const liveReadyAt = Date.now();
        const navigationTiming = await page.evaluate(() => {
          const navigation = performance.getEntriesByType("navigation")[0] as
            PerformanceNavigationTiming | undefined;
          if (!navigation) return null;
          return {
            responseStartMs: Math.round(navigation.responseStart),
            responseEndMs: Math.round(navigation.responseEnd),
            domInteractiveMs: Math.round(navigation.domInteractive),
            domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd),
          };
        });
        console.log(
          "OVERVIEW_REALTIME_STARTUP",
          JSON.stringify({
            navigationTiming,
            navigationToSocketMs: socketCreatedAt - navigationAt,
            socketToSnapshotMs: firstSnapshotReceivedAt - socketCreatedAt,
            snapshotToBaselineRequestMs:
              baselineRequestedAt - firstSnapshotReceivedAt,
            baselineResponseMs: baselineResponseAt - baselineRequestedAt,
            navigationToLiveMs: liveReadyAt - navigationAt,
            totalOverviewReads: requests.length,
            baselineReads: countBaselines(),
          }),
        );
        expect(countBaselines()).toBe(1);
        expect(sockets).toBe(1);
        const before = requests.length;
        // Force the real clock beyond the initial SQL cut. A fast runner
        // must exercise the same live-to-static boundary as a slow runner.
        const originalCut = Number(
          new URL(response.url()).searchParams.get("to"),
        );
        expect(Number.isSafeInteger(originalCut) && originalCut > 0).toBe(true);
        await expect
          .poll(() => Date.now(), { timeout: 70_000 })
          .toBeGreaterThan(originalCut + 1000);
        const secondAt = Date.now();
        await ctl("clock/set", { nowMs: secondAt });
        const second = await collect("/preview-next");
        expect(second.visitorId).toBe(first.visitorId);
        await expect
          .poll(() => pageviews.get("/preview-next")?.sessionId)
          .toBe(payload.viewsBaseline.distinct.sessionIds[0]);
        await assertLive(2, 1, 1, 0);
        const custom = waitForCollectResponse(v, {
          kind: "custom_event",
          pathname: "/preview-next",
        });
        await v.locator("#signup").click();
        expect((await custom).status()).toBe(204);
        const separate = await browser.newContext();
        try {
          await ctl("clock/set", { nowMs: Date.now() });
          const third = await collect(
            "/preview-new-visitor",
            await separate.newPage(),
          );
          expect(third.visitorId).not.toBe(first.visitorId);
          await assertLive(3, 2, 2, 1);
        } finally {
          await separate.close();
        }
        expect(requests.length).toBe(before);
        expect(sockets).toBe(1);
        await context.flushSite(page, id);
        const persisted = await context.readSiteOverview(page, id);
        expect(persisted.views).toBe(3);
        expect(persisted.visitors).toBe(2);
        expect(persisted.sessions).toBe(2);
        expect(persisted.bounces).toBe(1);
        console.log(
          "Automatic overview: overlap, distinct, bounce, custom event exclusion and zero incremental HTTP verified",
        );

        const changeSearch = async (key: string, value: string | null) =>
          page.evaluate(
            ({ key, value }) => {
              const url = new URL(location.href);
              if (value === null) url.searchParams.delete(key);
              else url.searchParams.set(key, value);
              history.replaceState(history.state, "", url);
              dispatchEvent(new Event("insightflare:url-state-change"));
            },
            { key, value },
          );
        const filteredResponse = page.waitForResponse((r) => {
          const url = new URL(r.url());
          return (
            url.pathname === "/api/private/overview" &&
            url.searchParams.get("filter[page.path]") === "/preview-next" &&
            Number(url.searchParams.get("to")) >= secondAt
          );
        });
        await changeSearch("filter[page.path]", "/preview-next");
        const filtered = await filteredResponse;
        expect(filtered.status()).toBe(200);
        expect((await filtered.json()).data.views).toBe(1);
        console.log(
          "P2 live-to-static cut:",
          JSON.stringify({
            originalCut,
            secondAt,
            filteredTo: Number(new URL(filtered.url()).searchParams.get("to")),
          }),
        );
        await expect(metrics).toHaveAttribute("data-overview-live", "false");
        await expect(metrics).toHaveAttribute("data-overview-views", "1", {
          timeout: 15000,
        });
        expect(countBaselines()).toBe(1);
        await ctl("clock/set", { nowMs: Date.now() });
        await changeSearch("filter[page.path]", null);
        await assertLive(3, 2, 2, 1);
        expect(countBaselines()).toBe(2);
        await changeSearch("compare", "previous");
        await expect(metrics).toHaveAttribute("data-overview-live", "false");
        expect(countBaselines()).toBe(2);
        await ctl("clock/set", { nowMs: Date.now() });
        await changeSearch("compare", null);
        await assertLive(3, 2, 2, 1);
        expect(countBaselines()).toBe(3);
        expect(sockets).toBe(1);

        // Disconnect the actual native browser socket. Any new report must
        // belong to a new snapshot generation, never the invalidated one.
        const closed = await page.evaluate(() => {
          const sockets =
            (window as Window & { __e2ePreviewSockets?: WebSocket[] })
              .__e2ePreviewSockets ?? [];
          const active = sockets.filter(
            (socket) => socket.readyState === WebSocket.OPEN,
          );
          for (const socket of active) socket.close(1000, "E2E gap");
          return active.length;
        });
        expect(closed).toBe(1);
        await expect
          .poll(() => sockets, { timeout: 15000 })
          .toBeGreaterThanOrEqual(2);
        await assertLive(3, 2, 2, 1);
        expect(countBaselines()).toBe(4);
        expect(snapshotCount).toBeGreaterThanOrEqual(2);
        expect(snapshotReceivedAt).toBeGreaterThan(0);
        // All snapshot refreshes share the native connection.
        expect(refreshMessages).toBeLessThanOrEqual(countBaselines());

        const automaticRequests = requests.length;
        const automaticSockets = sockets;
        await ctl("clock/set", { nowMs: Date.now() });
        await collect("/preview-refresh");
        await assertLive(4, 2, 2, 1);
        expect(requests.length).toBe(automaticRequests);
        expect(sockets).toBe(automaticSockets);
        await context.flushSite(page, id);
        expect((await context.readSiteOverview(page, id)).views).toBe(4);
        console.log(
          "Automatic overview: filter/compare exit and recovery, real reconnect recapture, incremental 3→4",
        );

        // Exercise the actual D1 rollup reader and private Worker response
        // with nonempty history, not only the small raw-tail browser fixture.
        const historyHours = 700,
          historyViews = 4000,
          hourMs = 3600000;
        const firstHour = hour - historyHours + 1;
        const historyId = (prefix: string, index: number) =>
          prefix + "-" + index.toString(16).padStart(32, "0");
        for (let offset = 0; offset < historyHours; offset += 50) {
          const rows: string[] = [];
          for (let i = offset; i < Math.min(offset + 50, historyHours); i++) {
            const start = Math.floor((i * historyViews) / historyHours);
            const stop = Math.floor(((i + 1) * historyViews) / historyHours);
            const visitors = Array.from({ length: stop - start }, (_, j) =>
              historyId("v", start + j),
            );
            const sessions = Array.from({ length: stop - start }, (_, j) => [
              historyId("s", start + j),
              1,
            ]);
            const count = stop - start,
              bucket = firstHour + i;
            rows.push(
              "(" +
                [
                  quotedId,
                  "(SELECT site_pk FROM site_identities WHERE site_id=" +
                    quotedId +
                    ")",
                  bucket,
                  count,
                  count,
                  count,
                  count,
                  "'" + JSON.stringify(visitors) + "'",
                  "'" + JSON.stringify(sessions) + "'",
                  (bucket + 1) * hourMs,
                ].join(",") +
                ")",
            );
          }
          await ctl("d1/execute", {
            sql:
              "INSERT INTO visit_hourly_rollups(site_id,site_pk,hour_bucket,views,sessions,visitors,bounces,visitor_set_json,session_counts_json,input_cutoff_ms) VALUES " +
              rows.join(",") +
              ";",
          });
        }
        await context.flushSite(page, id);
        const historyNow = Date.now() + 5000;
        await ctl("clock/set", { nowMs: historyNow });
        const measurements: {
          mode: string;
          wallMs: number;
          bytes: number;
          rowsRead: string | null;
          cache: string | null;
          baselineBytes: number;
        }[] = [];
        for (let iteration = 0; iteration < 3; iteration++) {
          const to = historyNow + iteration * 1000;
          const ordinaryPath =
            siteQueryPathForWindow(id, "overview", firstHour * hourMs, to) +
            "&includeDetail=1&interval=hour&timeZone=UTC";
          const candidatePath =
            ordinaryPath +
            "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
            (historyNow - 29 * 60_000);
          const read = async (mode: string, path: string) => {
            const start = performance.now();
            const response = await page.request.get(path, {
              headers: { "cache-control": "no-cache" },
            });
            const bytes = await response.body();
            const wallMs = performance.now() - start;
            expect(response.status()).toBe(200);
            const data = JSON.parse(bytes.toString("utf8"));
            const headers = response.headers();
            measurements.push({
              mode,
              wallMs,
              bytes: bytes.length,
              rowsRead: headers["x-insightflare-d1-rows-read"] ?? null,
              cache: headers["x-insightflare-cache"] ?? null,
              baselineBytes: data.viewsBaseline
                ? Buffer.byteLength(JSON.stringify(data.viewsBaseline))
                : 0,
            });
            expect(headers["x-insightflare-data-source"]).toBe("rollup");
            if (mode === "candidate")
              expect(headers["cache-control"]).toContain("no-store");
            return data;
          };
          // Alternate order to reduce warm-up bias. Wall times are descriptive,
          // not a flaky performance assertion or Cloudflare CPU measurement.
          const first = await read(
            iteration % 2 === 0 ? "ordinary" : "candidate",
            iteration % 2 === 0 ? ordinaryPath : candidatePath,
          );
          const second = await read(
            iteration % 2 === 0 ? "candidate" : "ordinary",
            iteration % 2 === 0 ? candidatePath : ordinaryPath,
          );
          const ordinary = iteration % 2 === 0 ? first : second,
            candidate = iteration % 2 === 0 ? second : first;
          expect(ordinary.data.views).toBe(historyViews + 4);
          expect(ordinary.viewsBaseline).toBeUndefined();
          expect(candidate.data).toEqual(ordinary.data);
          expect(candidate.detail).toEqual(ordinary.detail);
          expect(
            candidate.viewsBaseline.historicalViews +
              candidate.viewsBaseline.persistedTail.length,
          ).toBe(historyViews + 4);
          expect(candidate.viewsBaseline.distinct.visitorIds).toHaveLength(
            candidate.data.visitors,
          );
          expect(candidate.viewsBaseline.distinct.sessionIds).toHaveLength(
            candidate.data.sessions,
          );
          expect(
            candidate.viewsBaseline.identityTrend.visitorIndicesByBucket,
          ).toHaveLength(candidate.viewsBaseline.trend.length);
          expect(
            candidate.viewsBaseline.identityTrend.firstBucketBySession,
          ).toHaveLength(candidate.data.sessions);
          expect(candidate.viewsBaseline.dimensions).toBeUndefined();
          expect(
            Buffer.byteLength(JSON.stringify(candidate.viewsBaseline)),
          ).toBeLessThanOrEqual(512 * 1024);
        }
        console.log(
          "P2 long-history Worker response comparison: " +
            JSON.stringify(measurements),
        );
      } finally {
        await visitor.close();
      }
    } finally {
      await ctl("clock/set", { nowMs: previousClock });
    }
  });
}

/** Standalone authorization test: no overview baseline or clock changes. */
export function registerRealtimeRevocationScenario(context: E2eContext) {
  test("P2 isolated realtime member revocation", async ({ page, browser }) => {
    test.setTimeout(120_000);
    await signIn(page, "admin", context.adminPassword);
    const created = await apiRequest<{ team: { id: string; slug: string } }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        email: "p2-revoke-owner@example.test",
        name: "P2 Revoke Owner",
        password: "isolated-revoke-owner-password",
        systemRole: "user",
        teamName: "P2 Revoke Owner Team",
        teamSlug: "p2-revoke-owner-team",
        username: "p2-revoke-owner",
      },
    );
    expect(created.status).toBe(200);
    const team = created.payload.data!.team;
    const site = await apiRequest<{ id: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        teamId: team.id,
        name: "P2 Revoke Owner Site",
        domain: "revoke-owner.example.test",
        publicEnabled: false,
      },
    );
    expect(site.status).toBe(200);
    const id = site.payload.data!.id;
    expect(
      (
        await apiRequest(page, "POST", "/api/private/admin/site-config", {
          siteId: id,
          config: { domainWhitelist: ["127.0.0.1"] },
        })
      ).status,
    ).toBe(200);

    const member = await apiRequest<{ id: string }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        email: "p2-revoke-member@example.test",
        name: "P2 Revoked",
        password: "isolated-member-password",
        systemRole: "user",
        teamName: "P2 Member Team",
        teamSlug: "p2-revoke-member-team",
        username: "p2-revoke-member",
      },
    );
    expect(member.status).toBe(200);
    const memberId = member.payload.data!.id;
    expect(
      (
        await apiRequest(page, "POST", "/api/private/admin/members", {
          teamId: team.id,
          userId: memberId,
          role: "member",
          siteIds: [id],
        })
      ).status,
    ).toBe(200);

    await signIn(page, "p2-revoke-owner", "isolated-revoke-owner-password");
    const visitor = await browser.newContext();
    try {
      const v = await visitor.newPage();
      const collect = async (path: string) => {
        const received = waitForCollectResponse(v, {
          kind: "pageview",
          pathname: path,
        });
        await v.goto(
          context.testSiteURL + path + "?siteId=" + encodeURIComponent(id),
          { waitUntil: "domcontentloaded" },
        );
        expect((await received).status()).toBe(204);
      };
      // Independently authenticated native sockets: the owner retains
      // access, while the member's existing connection must be revoked.
      const memberContext = await browser.newContext({
        baseURL: new URL(page.url()).origin,
      });
      try {
        const memberPage = await memberContext.newPage();
        await signIn(
          memberPage,
          "p2-revoke-member",
          "isolated-member-password",
        );
        const observe = async (
          target: typeof page,
          probeKey = "__e2eRevocationProbe",
          acknowledge = true,
        ) =>
          target.evaluate(
            async ({ siteId, probeKey, acknowledge }) => {
              const endpoint = new URL(
                "/api/private/realtime/ws",
                location.origin,
              );
              endpoint.protocol =
                location.protocol === "https:" ? "wss:" : "ws:";
              endpoint.searchParams.set("siteId", siteId);
              endpoint.searchParams.set("snapshot", "compact-v1");
              const socket = new WebSocket(endpoint);
              const probe = {
                socket,
                events: 0,
                closeCode: null as number | null,
                revoked: false,
              };
              Object.defineProperty(window, probeKey, {
                value: probe,
                configurable: true,
              });
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                  () => reject(Error("Missing realtime snapshot")),
                  10000,
                );
                socket.addEventListener("message", (event) => {
                  const message = JSON.parse(String(event.data)) as {
                    type: string;
                  };
                  if (message.type === "snapshot") {
                    clearTimeout(timer);
                    resolve();
                  }
                  if (message.type === "event") probe.events++;
                  if (message.type === "authorization-revoked") {
                    probe.revoked = true;
                    // Mirror the product client on one connection; the other
                    // deliberately ignores close acknowledgement.
                    if (acknowledge)
                      socket.close(4003, "Authorization changed");
                  }
                });
                socket.addEventListener("close", (event) => {
                  probe.closeCode = event.code;
                  clearTimeout(timer);
                  reject(Error("Socket closed before snapshot"));
                });
              });
            },
            { siteId: id, probeKey, acknowledge },
          );
        const readProbe = async (
          target: typeof page,
          probeKey = "__e2eRevocationProbe",
        ) =>
          target.evaluate((probeKey) => {
            const probe = (
              window as Window & {
                __e2eRevocationProbe?: {
                  socket: WebSocket;
                  events: number;
                  revoked: boolean;
                  closeCode: number | null;
                };
              }
            )[probeKey as "__e2eRevocationProbe"];
            if (!probe) throw new Error("Missing revocation probe");
            return {
              state: probe.socket.readyState,
              events: probe.events,
              revoked: probe.revoked,
              closeCode: probe.closeCode,
            };
          }, probeKey);
        await observe(page);
        await observe(memberPage);
        const passiveProbe = "__e2eRevocationPassiveProbe";
        await observe(memberPage, passiveProbe, false);
        expect((await readProbe(memberPage, passiveProbe)).state).toBe(1);
        expect((await readProbe(memberPage)).state).toBe(1);
        const now = Date.now();
        const reportPath = siteQueryPathForWindow(
          id,
          "overview",
          now - 3600000,
          now,
        );
        expect((await memberPage.request.get(reportPath)).status()).toBe(200);
        expect(
          (
            await apiRequest(page, "PATCH", "/api/private/admin/members", {
              teamId: team.id,
              userId: memberId,
              intent: "remove",
            })
          ).status,
        ).toBe(200);
        await expect
          .poll(async () => (await readProbe(memberPage)).closeCode)
          .toBe(4003);
        expect((await readProbe(memberPage)).revoked).toBe(true);
        await expect
          .poll(async () => (await readProbe(memberPage, passiveProbe)).revoked)
          .toBe(true);
        const denied = await memberPage.request.get(reportPath);
        expect([403, 404]).toContain(denied.status());
        expect((await page.request.get(reportPath)).status()).toBe(200);
        const ownerBefore = await readProbe(page);
        const memberBefore = await readProbe(memberPage);
        const passiveBefore = await readProbe(memberPage, passiveProbe);
        expect(ownerBefore.state).toBe(1);
        await collect("/after-revocation");
        await expect
          .poll(async () => (await readProbe(page)).events)
          .toBeGreaterThan(ownerBefore.events);
        expect((await readProbe(memberPage)).events).toBe(memberBefore.events);
        expect((await readProbe(memberPage, passiveProbe)).events).toBe(
          passiveBefore.events,
        );
        const reconnect = await memberPage.evaluate(async (siteId) => {
          const url = new URL("/api/private/realtime/ws", location.origin);
          url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
          url.searchParams.set("siteId", siteId);
          return await new Promise<boolean>((resolve, reject) => {
            const socket = new WebSocket(url);
            const timer = setTimeout(() => {
              socket.close();
              reject(Error("Handshake did not settle"));
            }, 10000);
            socket.addEventListener("open", () => {
              clearTimeout(timer);
              socket.close();
              resolve(true);
            });
            socket.addEventListener("close", () => {
              clearTimeout(timer);
              resolve(false);
            });
          });
        }, id);
        expect(reconnect).toBe(false);
        console.log(
          "P2 member revocation: acknowledged close=4003; passive member received no subsequent traffic; private report and reconnect denied; owner retained access. Passive transport state=" +
            JSON.stringify(await readProbe(memberPage, passiveProbe)),
        );
      } finally {
        await memberContext.close();
      }
    } finally {
      await visitor.close();
    }
  });
}

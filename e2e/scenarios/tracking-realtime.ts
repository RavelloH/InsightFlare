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

    await page.goto(`/zh/app/${teamA?.slug}/analytics-a-example-test`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByText(String(expected?.overview.views), { exact: true }).first(),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-geo-map-mode="flat"]')).toBeVisible({
      timeout: 15_000,
    });

    const dashboardSsr = await page.request.get(
      `/zh/app/${teamA?.slug}/analytics-a-example-test`,
    );
    expect(dashboardSsr.status()).toBe(200);
    const dashboardHtml = await dashboardSsr.text();
    expect(dashboardHtml).toContain(siteA?.name || "");
    expect(dashboardHtml).not.toContain(
      'aria-busy="true" aria-label="Loading"',
    );

    await page.goto(`/zh/app/${teamA?.slug}/analytics-a-example-test/pages`, {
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
      const site = await apiRequest<{ id: string }>(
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
      const otherSite = await apiRequest<{ id: string }>(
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
          .locator("span.font-mono.font-semibold"),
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
        // Navigate via rendered application links, preserving the document
        // and the already established channel. The team page is a transit
        // route, not an independent realtime consumer.
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        const sitePath = teamPath + "/p4-native-example-test";
        const otherPath = teamPath + "/p4-empty-example-test";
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
      const site = await apiRequest<{ id: string }>(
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
        let snapshotReceivedAt = 0,
          snapshotCount = 0,
          refreshMessages = 0;
        const pageviews = new Map<
          string,
          { visitorId: string; sessionId: string }
        >();
        page.on("request", (request) => {
          if (/\/api\/private\/(?:overview|trend)\?/.test(request.url()))
            requests.push(request.url());
        });
        page.on("websocket", (ws) => {
          if (ws.url().includes("/api/private/realtime/ws")) {
            sockets++;
            ws.on("framesent", ({ payload }) => {
              if (payload === "refresh-snapshot-v1") refreshMessages++;
            });
            ws.on("framereceived", ({ payload }) => {
              try {
                const message = JSON.parse(String(payload));
                const data = message.data;
                if (message.type === "snapshot") {
                  snapshotReceivedAt = Date.now();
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
        await page.goto(
          "/zh/app/" + team.slug + "/preview-example-test?realtimePreview=1",
          { waitUntil: "domcontentloaded" },
        );
        const card = page.locator("[data-realtime-overview-preview]");
        if (process.env.INSIGHTFLARE_E2E_PRODUCTION === "1") {
          // A production build must ignore the developer-only URL switch.
          await expect.poll(() => sockets, { timeout: 20000 }).toBe(1);
          await expect(card).toHaveCount(0);
          const entry = page.locator("[data-realtime-observation-entry]");
          const enabled = process.env.VITE_REALTIME_OBSERVATION_MODE === "1";
          if (enabled) {
            await expect(entry).toBeVisible();
            await entry.click();
            await expect(
              card.getByText("实时观测 · 实验性", { exact: true }),
            ).toBeVisible();
            expect(
              requests.filter((x) => x.includes("includeViewsBaseline=1")),
            ).toHaveLength(0);
            const capture = card.getByRole("button", {
              name: "刷新总览并开始观测",
              exact: true,
            });
            await expect(capture).toBeEnabled({ timeout: 20000 });
            await ctl("clock/set", { nowMs: Date.now() });
            const result = page.waitForResponse((r) =>
              r.url().includes("includeViewsBaseline=1"),
            );
            await capture.click();
            const response = await result;
            expect(response.status()).toBe(200);
            expect(response.headers()["cache-control"]).toContain("no-store");
            expect((await response.json()).data.views).toBe(1);
            await expect(card.locator(".text-2xl")).toHaveText("1");
            await ctl("clock/set", { nowMs: Date.now() });
            await collect("/preview-production-next");
            await expect(card.locator(".text-2xl")).toHaveText("2", {
              timeout: 10000,
            });
            expect(sockets).toBe(1);
            expect(
              requests.filter((x) => x.includes("includeViewsBaseline=1")),
            ).toHaveLength(1);
            await card
              .getByRole("button", { name: "结束观测", exact: true })
              .click();
            await expect(card).toHaveCount(0);
            await expect(entry).toBeVisible();
          } else {
            await expect(entry).toHaveCount(0);
            // A valid direct private request must not bypass the compiled
            // server gate when the product is disabled.
            const now = Date.now();
            await ctl("clock/set", { nowMs: now });
            const normalPath =
              siteQueryPathForWindow(id, "overview", now - 86_400_000, now) +
              "&includeDetail=1&interval=hour&timeZone=UTC";
            const normal = await page.request.get(normalPath);
            expect(normal.status()).toBe(200);
            const normalData = await normal.json();
            const disabledPath =
              normalPath +
              "&includeViewsBaseline=1&viewsBaselineTailFromMs=" +
              (now - 29 * 60_000);
            const direct = await page.request.get(disabledPath);
            expect(direct.status()).toBe(200);
            // The private API's outer middleware disables browser caching
            // even when its internal response cache is used.
            expect(direct.headers()["cache-control"]).toBe(
              normal.headers()["cache-control"],
            );
            if (normal.headers()["x-insightflare-cache"]) {
              await expect
                .poll(async () => {
                  const cached = await page.request.get(disabledPath);
                  return cached.headers()["x-insightflare-cache"];
                })
                .toBe("HIT");
            } else {
              expect(direct.headers()["x-insightflare-cache"]).toBeUndefined();
            }
            const ordinary = await direct.json();
            expect(ordinary.data).toEqual(normalData.data);
            expect(ordinary.detail).toEqual(normalData.detail);
            expect(ordinary.data.views).toBe(1);
            expect(ordinary.viewsBaseline).toBeUndefined();
            await ctl("clock/set", { nowMs: Date.now() });
            await collect("/preview-production-next");
            await expect(
              page.locator("[data-overview-activity-notice]"),
            ).toBeVisible({ timeout: 15000 });
            await expect(card).toHaveCount(0);
            expect(
              requests.filter((x) => x.includes("includeViewsBaseline=1")),
            ).toHaveLength(0);
          }
          await context.flushSite(page, id);
          expect((await context.readSiteOverview(page, id)).views).toBe(2);
          console.log(
            "Production observation smoke: flag=" +
              (enabled ? "1" : "0") +
              ", sockets=" +
              sockets +
              ", persisted views=2",
          );
          return;
        }
        await expect(card).toBeVisible({ timeout: 30_000 });
        const button = card.getByRole("button", {
          name: "Refresh summary and capture preview",
        });
        await expect(button).toBeEnabled({ timeout: 20_000 });
        await ctl("clock/set", { nowMs: Date.now() });
        const responsePromise = page.waitForResponse((r) =>
          r.url().includes("includeViewsBaseline=1"),
        );
        await button.click();
        const response = await responsePromise;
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
        const total = card.locator(".text-2xl");
        await expect(total).toHaveText("1", { timeout: 10_000 });
        const distinct = card.locator("[data-realtime-observed-distinct]");
        await expect(distinct).toContainText("Observed visitors: 1");
        await expect(distinct).toContainText("Observed sessions: 1");
        await expect(distinct).toContainText("Observed bounce rate: 100%");
        await expect(distinct).toContainText("Observed views / session: 1");
        await expect(
          card.getByText("Observed increment: +0", { exact: true }),
        ).toBeVisible();
        const reportDimensions = card.locator(
          "[data-realtime-report-dimensions]",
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
        const assertDimensionTotals = async (expected: number) => {
          for (const field of ["country", "deviceType"]) {
            const values = reportDimensions.locator(
              "[data-report-dimension=" +
                field +
                "] [data-report-dimension-count]",
            );
            await expect
              .poll(async () =>
                (await values.allTextContents()).reduce(
                  (sum, value) => sum + Number(value),
                  0,
                ),
              )
              .toBe(expected);
          }
        };
        await assertDimensionTotals(1);
        expect(payload.viewsBaseline.identityTrend).toBeDefined();
        const assertIdentityTrend = async (
          visitors: number,
          sessions: number,
        ) => {
          for (const [field, expected] of [
            ["visitors", visitors],
            ["sessions", sessions],
          ] as const) {
            const graph = card.locator("[data-identity-trend=" + field + "]");
            await expect(graph).toBeVisible();
            await expect
              .poll(async () =>
                (
                  await graph
                    .locator("[data-bucket-count]")
                    .evaluateAll((elements) =>
                      elements.map((el) =>
                        Number(el.getAttribute("data-bucket-count")),
                      ),
                    )
                ).reduce((sum, value) => sum + value, 0),
              )
              .toBe(expected);
          }
        };
        await assertIdentityTrend(1, 1);
        const dimensions = card.locator("[data-realtime-increment-dimensions]");
        await expect(dimensions).toContainText("尚未观测到新增浏览。");
        const countBefore = requests.length;
        const second = await collect("/preview-next");
        expect(second.visitorId).toBe(first.visitorId);
        await expect
          .poll(() => pageviews.get("/preview-next")?.sessionId)
          .toBe(payload.viewsBaseline.distinct.sessionIds[0]);
        const sessionCount = 1;
        await expect(total).toHaveText("2", { timeout: 10_000 });
        await expect(
          card.getByText("Observed increment: +1", { exact: true }),
        ).toBeVisible();
        await expect(card.locator("[data-realtime-views-trend]")).toBeVisible();
        const paths = dimensions.locator("[data-increment-dimension=pathname]");
        await expect(paths).toContainText("/preview-next");
        await assertDimensionTotals(2);
        await assertIdentityTrend(1, 1);
        await expect(paths).not.toContainText("/preview-initial");
        await expect(distinct).toContainText("Observed visitors: 1");
        await expect(distinct).toContainText(
          "Observed sessions: " + sessionCount,
        );
        await expect(distinct).toContainText("Observed bounce rate: 0%");
        const activityNotice = page.locator("[data-overview-activity-notice]");
        await expect(activityNotice).toBeVisible();
        await expect(activityNotice).toContainText(
          "已收到新的浏览活动，下方指标仍为统计快照。",
        );
        await activityNotice
          .getByRole("button", { name: "关闭", exact: true })
          .click();
        await expect(activityNotice).toBeHidden();
        await expect(distinct).toContainText("Observed views / session: 2");
        // Real custom event must not contribute another pageview.
        const custom = waitForCollectResponse(v, {
          kind: "custom_event",
          pathname: "/preview-next",
        });
        await v.locator("#signup").click();
        expect((await custom).status()).toBe(204);
        const separate = await browser.newContext();
        let finalSessions: number;
        try {
          const third = await collect(
            "/preview-new-visitor",
            await separate.newPage(),
          );
          expect(third.visitorId).not.toBe(first.visitorId);
          await expect
            .poll(() => pageviews.get("/preview-new-visitor")?.sessionId)
            .toBeTruthy();
          finalSessions = new Set([
            ...payload.viewsBaseline.distinct.sessionIds,
            pageviews.get("/preview-new-visitor")!.sessionId,
          ]).size;
          expect(finalSessions).toBe(sessionCount + 1);
          await expect(total).toHaveText("3", { timeout: 10_000 });
          await expect(paths).toContainText("/preview-new-visitor");
          await assertDimensionTotals(3);
          await assertIdentityTrend(2, 2);
          await expect(paths).not.toContainText("/preview-initial");
          await expect(
            dimensions.locator("[data-increment-dimension]"),
          ).toHaveCount(4);
          await expect(distinct).toContainText("Observed visitors: 2");
          await expect(distinct).toContainText(
            "Observed sessions: " + finalSessions,
          );
          await expect(distinct).toContainText("Observed bounce rate: 50%");
          await expect(activityNotice).toBeHidden();
          await expect(distinct).toContainText("Observed views / session: 1.5");
        } finally {
          await separate.close();
        }
        await context.flushSite(page, id);
        const oracleStart = requests.length;
        expect(oracleStart).toBe(countBefore);
        const persisted = await context.readSiteOverview(page, id);
        expect(persisted.views).toBe(3);
        expect(persisted.visitors).toBe(2);
        expect(persisted.sessions).toBe(finalSessions);
        expect(persisted.bounces).toBe(1);
        const oracleEnd = requests.length;
        // Wait through at least one full local publication tick.
        await v.waitForTimeout(1200);
        await expect(total).toHaveText("3");
        expect(requests.length).toBe(oracleEnd);
        expect(
          requests.filter((x) => x.includes("includeViewsBaseline=1")),
        ).toHaveLength(1);
        expect(sockets).toBe(1);
        console.log(
          "P2 overlap and distinct verified: views=3, visitors=2, sessions=" +
            finalSessions +
            "; single WS and baseline",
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
        const countBaselines = () =>
          requests.filter((x) => x.includes("includeViewsBaseline=1")).length;
        // Filter changes happen within the mounted route (not a reload).
        await changeSearch("filter[page.path]", "/preview-next");
        await expect(activityNotice).toBeHidden();
        await expect(total).toHaveCount(0);
        await expect(card.getByRole("img")).toHaveCount(0);
        await changeSearch("filter[page.path]", null);
        await expect(
          card.getByRole("button", { name: "Pause and resume to try again" }),
        ).toBeDisabled();
        await expect(total).toHaveCount(0);
        expect(countBaselines()).toBe(1);
        console.log(
          "P2 filter scope cleared without resurrecting old generation or querying a new baseline",
        );
        // Rearm and capture on the same native socket, without reloading.
        await card.getByRole("button", { name: "Pause observation" }).click();
        await expect(
          card.getByText("Observation paused.", { exact: false }),
        ).toBeVisible();
        await card.getByRole("button", { name: "Resume observation" }).click();
        expect(countBaselines()).toBe(1);
        await expect
          .poll(() => snapshotReceivedAt, { timeout: 10000 })
          .toBeGreaterThan(0);
        await expect
          .poll(() => Date.now() - snapshotReceivedAt, { timeout: 40000 })
          .toBeGreaterThanOrEqual(30_500);
        const priorSnapshots = snapshotCount;
        const priorRequests = requests.length;
        await card
          .getByRole("button", { name: "Refresh shared snapshot", exact: true })
          .click();
        await expect(
          card.locator("[data-preview-snapshot-refresh]"),
        ).toHaveText("Shared snapshot is fresh.", { timeout: 15000 });
        expect(refreshMessages).toBe(1);
        expect(snapshotCount).toBe(priorSnapshots + 1);
        expect(sockets).toBe(1);
        expect(requests.length).toBe(priorRequests);
        await ctl("clock/set", { nowMs: Date.now() });
        await card
          .getByRole("button", { name: "Refresh report window", exact: true })
          .click();
        await expect(button).toBeEnabled({ timeout: 20000 });
        expect(countBaselines()).toBe(1);
        await ctl("clock/set", { nowMs: Date.now() });
        const recapture = page.waitForResponse((r) =>
          r.url().includes("includeViewsBaseline=1"),
        );
        await button.click();
        expect((await recapture).status()).toBe(200);
        await expect(total).toHaveText("3", { timeout: 10_000 });
        expect(sockets).toBe(1);
        expect(countBaselines()).toBe(2);
        console.log(
          "P2 same-page recapture: one explicit compact snapshot refresh, no additional WebSocket",
        );
        // Force a real native close, not a synthetic channel state.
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
        await expect(total).toHaveCount(0);
        await expect(card.getByRole("img")).toHaveCount(0);
        await expect
          .poll(() => sockets, { timeout: 15_000 })
          .toBeGreaterThanOrEqual(2);
        await expect(total).toHaveCount(0);
        expect(countBaselines()).toBe(2);
        console.log(
          "P2 real socket close/reconnect invalidated the candidate; no implicit baseline repair",
        );
        await changeSearch("compare", "previous");
        await expect(total).toHaveCount(0);
        await changeSearch("compare", null);
        await expect(total).toHaveCount(0);
        expect(countBaselines()).toBe(2);
        const beforeResume = requests.filter((x) =>
          x.includes("includeViewsBaseline=1"),
        ).length;
        await card.getByRole("button", { name: "Pause observation" }).click();
        await expect(
          card.getByText("Observation paused.", { exact: false }),
        ).toBeVisible();
        await expect(total).toHaveCount(0);
        await card.getByRole("button", { name: "Resume observation" }).click();
        await expect(total).toHaveCount(0);
        expect(countBaselines()).toBe(beforeResume);
        await changeSearch("realtimePreview", null);
        await expect(card).toHaveCount(0);
        // Refresh the ordinary report, not the preview. A new event only
        // raises the notice; a user click advances the shared report window.
        await ctl("clock/set", { nowMs: Date.now() });
        await collect("/preview-refresh");
        await context.flushSite(page, id);
        await expect(activityNotice).toBeVisible({ timeout: 15000 });
        const refresh = activityNotice.getByRole("button", {
          name: "刷新",
          exact: true,
        });
        await expect(refresh).toBeEnabled({ timeout: 15000 });
        await ctl("clock/set", { nowMs: Date.now() });
        const earliest = Date.now();
        const refreshedResponse = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/private/overview" &&
            url.searchParams.get("includeDetail") === "1" &&
            url.searchParams.get("includeChange") === "1" &&
            !url.searchParams.has("includeViewsBaseline") &&
            Number(url.searchParams.get("to")) >= earliest - 1000
          );
        });
        await refresh.click();
        const refreshed = await refreshedResponse;
        expect(refreshed.status()).toBe(200);
        expect(
          Number(new URL(refreshed.url()).searchParams.get("to")),
        ).toBeLessThanOrEqual(Date.now());
        expect((await refreshed.json()).data.views).toBe(4);
        await expect(activityNotice).toBeHidden();
        expect(countBaselines()).toBe(beforeResume);
        console.log(
          "P2 explicit report refresh: current precise window, ordinary SQL views=4, no new baseline",
        );
        const entry = page.locator("[data-realtime-observation-entry]");
        if (process.env.VITE_REALTIME_OBSERVATION_MODE === "1") {
          const previousSockets = sockets,
            previousBaselines = countBaselines();
          await expect(entry).toBeVisible();
          await entry.click();
          await expect(
            card.getByText("实时观测 · 实验性", { exact: true }),
          ).toBeVisible();
          await expect(
            card.getByText("观测数据可能不完整", { exact: false }),
          ).toBeVisible();
          expect(countBaselines()).toBe(previousBaselines);
          expect(sockets).toBe(previousSockets);
          await card
            .getByRole("button", { name: "刷新共享快照", exact: true })
            .click();
          await expect(
            card.locator("[data-preview-snapshot-refresh]"),
          ).toHaveText("共享快照已更新。", { timeout: 15000 });
          const capture = card.getByRole("button", {
            name: "刷新总览并开始观测",
            exact: true,
          });
          await expect(capture).toBeEnabled({ timeout: 15000 });
          await ctl("clock/set", { nowMs: Date.now() });
          const result = page.waitForResponse((r) =>
            r.url().includes("includeViewsBaseline=1"),
          );
          await capture.click();
          expect((await result).status()).toBe(200);
          await expect(total).toHaveText("4", { timeout: 10000 });
          expect(countBaselines()).toBe(previousBaselines + 1);
          expect(sockets).toBe(previousSockets);
          await card
            .getByRole("button", { name: "结束观测", exact: true })
            .click();
          await expect(card).toHaveCount(0);
          await expect(entry).toBeVisible();
          await entry.click();
          await expect(card).toBeVisible();
          await changeSearch("filter[page.path]", "/preview-next");
          await expect(card).toHaveCount(0);
          await expect(entry).toHaveCount(0);
          await changeSearch("filter[page.path]", null);
          await expect(entry).toBeVisible();
          await expect(card).toHaveCount(0);
          expect(countBaselines()).toBe(previousBaselines + 1);
          console.log(
            "P2 product observation opt-in, capture, stop and scope isolation verified",
          );
        } else await expect(entry).toHaveCount(0);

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

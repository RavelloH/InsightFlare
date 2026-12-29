import { expect, test } from "@playwright/test";

import { apiRequest, apiV1Request } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

type SavedFilter = {
  filterDsl: string;
  id: string;
  isOwner: boolean;
  name: string;
  visibility: "private" | "team";
};

type TeamDashboard = {
  sites: Array<{ id: string; overview: { views: number } }>;
  trend: unknown[];
};

type TimeRange = {
  from: string;
  kind: "absolute";
  timeZone: "UTC";
  to: string;
};

function absoluteTimeRange(fromMs: number, toMs: number): TimeRange {
  return {
    from: new Date(fromMs).toISOString(),
    kind: "absolute",
    timeZone: "UTC",
    to: new Date(toMs).toISOString(),
  };
}

export function registerNonFunnelCoverageScenarios(context: E2eContext) {
  const { browserNowMs, flushSite, seed, testSiteURL } = context;
  const {
    memberA: memberAPassword,
    ownerA: ownerAPassword,
    outsider: outsiderPassword,
    restrictedA: restrictedAPassword,
  } = context.passwords;

  test("25. logout invalidates the private session and can recover", async ({
    page,
  }) => {
    await signIn(page, "owner-a", ownerAPassword);

    const loggedOut = await apiRequest<unknown>(
      page,
      "DELETE",
      "/api/public/session",
    );
    expect(loggedOut.status).toBe(200);

    const privateSession = await apiRequest<unknown>(
      page,
      "GET",
      "/api/private/session",
      undefined,
      "no-store",
    );
    expect(privateSession.status).toBe(401);

    await signIn(page, "owner-a", ownerAPassword);
    const recoveredSession = await apiRequest<unknown>(
      page,
      "GET",
      "/api/private/session",
      undefined,
      "no-store",
    );
    expect(recoveredSession.status).toBe(200);
  });

  test("26. notification preferences persist channel and attention settings", async ({
    page,
  }) => {
    await signIn(page, "owner-a", ownerAPassword);

    const initial = await apiRequest<{
      attention: { alertsCreateUnread: boolean };
      email: boolean;
      inApp: boolean;
      webPush: boolean;
    }>(
      page,
      "GET",
      "/api/private/notifications/preferences",
      undefined,
      "no-store",
    );
    expect(initial.status).toBe(200);
    expect(initial.payload.data).toMatchObject({
      email: true,
      inApp: true,
      webPush: false,
    });

    const updated = await apiRequest<typeof initial.payload.data>(
      page,
      "PATCH",
      "/api/private/notifications/preferences",
      { attention: { alertsCreateUnread: false }, email: false },
    );
    expect(updated.status).toBe(200);
    expect(updated.payload.data).toMatchObject({
      attention: { alertsCreateUnread: false },
      email: false,
      inApp: true,
      webPush: false,
    });

    const persisted = await apiRequest<typeof initial.payload.data>(
      page,
      "GET",
      "/api/private/notifications/preferences",
      undefined,
      "no-store",
    );
    expect(persisted.status).toBe(200);
    expect(persisted.payload.data).toMatchObject({
      attention: { alertsCreateUnread: false },
      email: false,
    });

    const restored = await apiRequest<typeof initial.payload.data>(
      page,
      "PATCH",
      "/api/private/notifications/preferences",
      { attention: { alertsCreateUnread: true }, email: true },
    );
    expect(restored.status).toBe(200);
    expect(restored.payload.data).toMatchObject({
      attention: { alertsCreateUnread: true },
      email: true,
    });
  });

  test("27. collector deduplicates IDs and rejects a non-whitelisted origin", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    expect(siteA).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const before = await context.readSiteOverview(page, siteA?.id || "");
    const now = browserNowMs();
    const visitId = `e2e-dedupe-visit-${context.runId}`;
    const common = {
      hostname: "127.0.0.1",
      siteId: siteA?.id || "",
      timestamp: now,
      visitorId: `e2e-dedupe-visitor-${context.runId}`,
      visitId,
    };
    const allowedOrigin = new URL(testSiteURL).origin;
    const collect = (payload: Record<string, unknown>, origin?: string) =>
      page.request.post("/collect", {
        data: payload,
        headers: {
          origin: origin || allowedOrigin,
          "content-type": "application/json",
        },
      });

    const firstVisit = await collect({
      ...common,
      kind: "pageview",
      pathname: "/e2e-dedupe",
    });
    expect(firstVisit.status()).toBe(204);
    const duplicateVisit = await collect({
      ...common,
      kind: "pageview",
      pathname: "/e2e-dedupe",
    });
    expect(duplicateVisit.status()).toBe(204);
    await flushSite(page, siteA?.id || "");

    const event = {
      ...common,
      eventData: { source: "e2e" },
      eventId: `e2e-dedupe-event-${context.runId}`,
      eventName: "e2e_idempotent_event",
      kind: "custom_event",
      pathname: "/e2e-dedupe",
    };
    const firstEvent = await collect(event);
    expect(firstEvent.status()).toBe(204);
    const duplicateEvent = await collect(event);
    expect(duplicateEvent.status()).toBe(204);
    await flushSite(page, siteA?.id || "");

    const afterDuplicates = await context.readSiteOverview(
      page,
      siteA?.id || "",
    );
    expect(afterDuplicates.views).toBe(before.views + 1);
    const eventTypes = await apiRequest<{
      items: Array<{ label: string; views: number }>;
    }>(
      page,
      "GET",
      context.siteQueryPath(siteA?.id || "", "event-types"),
      undefined,
      "no-store",
    );
    expect(eventTypes.status).toBe(200);
    expect(eventTypes.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "e2e_idempotent_event", views: 1 }),
      ]),
    );

    const blocked = await collect(
      {
        ...common,
        kind: "pageview",
        pathname: "/e2e-blocked-origin",
        timestamp: now + 1,
        visitId: `${visitId}-blocked`,
      },
      "https://blocked.example.test",
    );
    expect(blocked.status()).toBe(204);
    await flushSite(page, siteA?.id || "");
    expect(await context.readSiteOverview(page, siteA?.id || "")).toEqual(
      afterDuplicates,
    );
  });

  test("28. public sharing exposes analytics but enforces privacy policy", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    expect(siteA).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const privateOverview = await context.readSiteOverview(
      page,
      siteA?.id || "",
    );
    const enabled = await apiRequest<{
      id: string;
      publicEnabled: boolean;
      publicSlug: string;
    }>(page, "PATCH", "/api/private/admin/sites", {
      publicEnabled: true,
      publicSlug: "e2e-public-analytics",
      siteId: siteA?.id || "",
    });
    expect(enabled.status).toBe(200);
    expect(enabled.payload.data).toMatchObject({
      id: siteA?.id,
      publicEnabled: true,
      publicSlug: "e2e-public-analytics",
    });

    await page.context().clearCookies();
    const queryToMs = browserNowMs();
    const queryFromMs = queryToMs - 24 * 60 * 60 * 1000;
    const query = `from=${queryFromMs}&to=${queryToMs}`;
    const publicOverview = await apiRequest<{ views: number }>(
      page,
      "GET",
      `/api/public/share/e2e-public-analytics/overview?${query}`,
      undefined,
      "no-store",
    );
    expect(publicOverview.status).toBe(200);
    expect(publicOverview.payload.data).toMatchObject({
      views: privateOverview.views,
    });

    const publicPages = await apiRequest<{
      items: Array<{ pathname: string; views: number }>;
    }>(
      page,
      "GET",
      `/api/public/share/e2e-public-analytics/pages?${query}`,
      undefined,
      "no-store",
    );
    expect(publicPages.status).toBe(200);
    expect(publicPages.payload.data?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pathname: "/", views: 1 }),
        expect.objectContaining({ pathname: "/product", views: 1 }),
      ]),
    );

    const hiddenFilter = await apiRequest<unknown>(
      page,
      "GET",
      `/api/public/share/e2e-public-analytics/overview?${query}&query=secret`,
      undefined,
      "no-store",
    );
    expect(hiddenFilter.status).toBe(404);

    const hiddenDimension = await apiRequest<unknown>(
      page,
      "GET",
      `/api/public/share/e2e-public-analytics/client-cross-breakdown?${query}&primaryDimension=page.query&secondaryDimension=device.type`,
      undefined,
      "no-store",
    );
    expect(hiddenDimension.status).toBe(404);

    await signIn(page, "owner-a", ownerAPassword);
    const disabled = await apiRequest<{
      publicEnabled: boolean;
      publicSlug: string;
    }>(page, "PATCH", "/api/private/admin/sites", {
      publicEnabled: false,
      siteId: siteA?.id || "",
    });
    expect(disabled.status).toBe(200);
    expect(disabled.payload.data).toMatchObject({
      publicEnabled: false,
      publicSlug: "",
    });
    await page.context().clearCookies();
    const unavailable = await apiRequest<unknown>(
      page,
      "GET",
      `/api/public/share/e2e-public-analytics/overview?${query}`,
      undefined,
      "no-store",
    );
    expect(unavailable.status).toBe(404);
  });

  test("29. team dashboard aggregates sites and enforces site scope", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const teamA = seed.teams.teamA;
    const siteA = seed.sites.siteA;
    const siteB = seed.sites.siteB;
    const historyFromMs = seed.history?.siteB?.fromMs;
    expect(teamA).toBeDefined();
    expect(siteA).toBeDefined();
    expect(siteB).toBeDefined();
    expect(historyFromMs).toEqual(expect.any(Number));

    const dashboardPath = `/api/private/team-dashboard?teamId=${encodeURIComponent(teamA?.id || "")}&from=${historyFromMs}&to=${browserNowMs()}&interval=day&timeZone=UTC`;

    await signIn(page, "owner-a", ownerAPassword);
    const ownerDashboard = await apiRequest<TeamDashboard>(
      page,
      "GET",
      dashboardPath,
      undefined,
      "no-store",
    );
    expect(ownerDashboard.status).toBe(200);
    expect(
      ownerDashboard.payload.data?.sites.map((site) => site.id).sort(),
    ).toEqual([siteA?.id, siteB?.id].sort());
    expect(ownerDashboard.payload.data?.sites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: siteA?.id,
          overview: expect.objectContaining({ views: expect.any(Number) }),
        }),
        expect.objectContaining({
          id: siteB?.id,
          overview: expect.objectContaining({ views: 120 }),
        }),
      ]),
    );
    expect(ownerDashboard.payload.data?.trend).toEqual(expect.any(Array));

    const oversizedDashboard = await apiRequest<unknown>(
      page,
      "GET",
      `/api/private/team-dashboard?teamId=${encodeURIComponent(teamA?.id || "")}&from=0&to=${browserNowMs()}&interval=day&timeZone=UTC`,
      undefined,
      "no-store",
    );
    expect(oversizedDashboard.status).toBe(422);
    expect(oversizedDashboard.payload).toMatchObject({
      ok: false,
      error: { code: "too_many_buckets" },
    });

    await signIn(page, "restricted-a", restrictedAPassword);
    const restrictedDashboard = await apiRequest<TeamDashboard>(
      page,
      "GET",
      dashboardPath,
      undefined,
      "no-store",
    );
    expect(restrictedDashboard.status).toBe(200);
    expect(
      restrictedDashboard.payload.data?.sites.map((site) => site.id),
    ).toEqual([siteA?.id]);

    await signIn(page, "outsider", outsiderPassword);
    const deniedDashboard = await apiRequest<unknown>(
      page,
      "GET",
      dashboardPath,
      undefined,
      "no-store",
    );
    expect(deniedDashboard.status).toBe(404);
  });

  test("30. saved filters preserve ownership, visibility, and update/delete rules", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    const memberA = seed.users.memberA;
    expect(siteA).toBeDefined();
    expect(memberA).toBeDefined();

    const filterPath = `/api/private/saved-filters?siteId=${encodeURIComponent(siteA?.id || "")}`;
    const filterItemPath = (filterId: string) =>
      `/api/private/saved-filters/${encodeURIComponent(filterId)}?siteId=${encodeURIComponent(siteA?.id || "")}`;
    const teamFilterInput = {
      description: "Shared E2E filter",
      filterDsl: 'page.path eq "/e2e-saved-filter"',
      name: "E2E shared filter",
      visibility: "team",
    };
    const privateFilterInput = {
      description: "Private E2E filter",
      filterDsl: 'geo.country eq "CN"',
      name: "E2E private filter",
      visibility: "private",
    };

    await signIn(page, "owner-a", ownerAPassword);
    const createdTeam = await apiRequest<{ filter: SavedFilter }>(
      page,
      "POST",
      filterPath,
      teamFilterInput,
    );
    expect(createdTeam.status).toBe(201);
    expect(createdTeam.payload.filter).toMatchObject({
      filterDsl: teamFilterInput.filterDsl,
      isOwner: true,
      name: teamFilterInput.name,
      visibility: "team",
    });
    const teamFilterId = createdTeam.payload.filter?.id || "";

    const duplicate = await apiRequest<unknown>(
      page,
      "POST",
      filterPath,
      teamFilterInput,
    );
    expect(duplicate.status).toBe(400);
    expect(JSON.stringify(duplicate.payload)).toContain(
      "duplicate_saved_filter_dsl",
    );

    const createdPrivate = await apiRequest<{ filter: SavedFilter }>(
      page,
      "POST",
      filterPath,
      privateFilterInput,
    );
    expect(createdPrivate.status).toBe(201);
    const privateFilterId = createdPrivate.payload.filter?.id || "";

    await signIn(page, "member-a", memberAPassword);
    const memberList = await apiRequest<{ items: SavedFilter[] }>(
      page,
      "GET",
      filterPath,
      undefined,
      "no-store",
    );
    expect(memberList.status).toBe(200);
    expect(memberList.payload.items).toEqual([
      expect.objectContaining({ id: teamFilterId, isOwner: false }),
    ]);

    const sharedDetail = await apiRequest<{ filter: SavedFilter }>(
      page,
      "GET",
      filterItemPath(teamFilterId),
      undefined,
      "no-store",
    );
    expect(sharedDetail.status).toBe(200);
    expect(sharedDetail.payload.filter).toMatchObject({
      id: teamFilterId,
      isOwner: false,
    });
    const hiddenPrivate = await apiRequest<unknown>(
      page,
      "GET",
      filterItemPath(privateFilterId),
      undefined,
      "no-store",
    );
    expect(hiddenPrivate.status).toBe(404);

    const memberUpdate = await apiRequest<unknown>(
      page,
      "PUT",
      filterItemPath(teamFilterId),
      teamFilterInput,
    );
    expect(memberUpdate.status).toBe(403);

    await signIn(page, "owner-a", ownerAPassword);
    const updated = await apiRequest<{ filter: SavedFilter }>(
      page,
      "PUT",
      filterItemPath(teamFilterId),
      {
        ...teamFilterInput,
        description: "Updated shared E2E filter",
        filterDsl: 'page.path eq "/e2e-saved-filter-updated"',
        name: "E2E updated shared filter",
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.payload.filter).toMatchObject({
      description: "Updated shared E2E filter",
      filterDsl: 'page.path eq "/e2e-saved-filter-updated"',
      name: "E2E updated shared filter",
    });

    for (const filterId of [teamFilterId, privateFilterId]) {
      const deleted = await apiRequest<{ deletedId: string }>(
        page,
        "DELETE",
        filterItemPath(filterId),
      );
      expect(deleted.status).toBe(200);
      expect(deleted.payload.deletedId).toBe(filterId);
    }
  });

  test("31. V1 analytics read endpoints return typed data for a scoped key", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const siteA = seed.sites.siteA;
    const analyticsKey = seed.apiKeys.analyticsRead?.secret;
    expect(siteA).toBeDefined();
    expect(analyticsKey).toBeTruthy();

    await signIn(page, "owner-a", ownerAPassword);
    const fromMs =
      seed.history?.siteB?.fromMs ?? browserNowMs() - 120 * 24 * 60 * 60 * 1000;
    const timeRange = absoluteTimeRange(fromMs, browserNowMs());
    const base = `/api/v1/sites/${encodeURIComponent(siteA?.id || "")}/analytics`;
    const requests: Array<{
      body: Record<string, unknown>;
      name: string;
      path: string;
    }> = [
      {
        body: { timeRange, interval: "day" },
        name: "timeseries",
        path: "timeseries",
      },
      {
        body: { timeRange, limit: 10 },
        name: "breakdown",
        path: "breakdowns/page.path",
      },
      {
        body: {
          primaryDimension: "page.path",
          primaryLimit: 5,
          secondaryDimension: "client.browser",
          secondaryLimit: 5,
          timeRange,
        },
        name: "cross-breakdowns",
        path: "cross-breakdowns",
      },
      {
        body: { page: { limit: 10 }, timeRange },
        name: "pages",
        path: "pages",
      },
      {
        body: { page: { limit: 10 }, timeRange },
        name: "referrers",
        path: "referrers",
      },
      { body: { timeRange, limit: 10 }, name: "channels", path: "channels" },
      {
        body: { field: "page.path", timeRange },
        name: "filter-values",
        path: "filter-values",
      },
      {
        body: { granularity: "day", timeRange },
        name: "retention",
        path: "retention/cohorts",
      },
      {
        body: { timeRange },
        name: "performance-summary",
        path: "performance/summary",
      },
      {
        body: { interval: "day", timeRange },
        name: "performance-timeseries",
        path: "performance/timeseries",
      },
      { body: { timeRange }, name: "events-summary", path: "events/summary" },
      {
        body: { timeRange, interval: "day" },
        name: "events-timeseries",
        path: "events/timeseries",
      },
      { body: { timeRange }, name: "event-types", path: "event-types" },
    ];

    const schema = await apiV1Request<{
      dimensions: unknown[];
      operations: unknown[];
    }>(page, "GET", `${base}/schema`, analyticsKey || "");
    expect(schema.status).toBe(200);
    expect(schema.payload.data?.dimensions).toEqual(expect.any(Array));
    expect(schema.payload.data?.operations).toEqual(expect.any(Array));

    for (const request of requests) {
      const response = await apiV1Request<unknown>(
        page,
        "POST",
        `${base}/${request.path}`,
        analyticsKey || "",
        request.body,
      );
      expect(response.status, request.name).toBe(200);
      expect(response.payload.data, request.name).toBeDefined();
      expect(response.payload.meta, request.name).toBeDefined();
    }

    const unsupportedDimension = await apiV1Request<unknown>(
      page,
      "POST",
      `${base}/cross-breakdowns`,
      analyticsKey || "",
      {
        primaryDimension: "page.path",
        secondaryDimension: "device.type",
        timeRange,
      },
    );
    expect(unsupportedDimension.status).toBe(422);
    expect(unsupportedDimension.payload).toMatchObject({
      error: { code: "dimension_not_supported" },
    });
  });

  test("32. Goals create, lazy-load, detail, edit, permissions, and API parity", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const siteA = seed.sites.siteA;
    const teamA = seed.teams.teamA;
    const analyticsKey = seed.apiKeys.analyticsRead?.secret;
    expect(siteA).toBeDefined();
    expect(teamA).toBeDefined();
    expect(analyticsKey).toBeTruthy();

    await signIn(page, "owner-a", ownerAPassword);
    const now = context.currentE2eNowMs();
    const eventName = `e2e_goal_purchase_${context.runId}`;
    await context.seedGoalEvents(page, siteA?.id || "", eventName);

    const goalPath = `/api/private/goals?siteId=${encodeURIComponent(siteA?.id || "")}`;
    const created = await apiRequest<{
      goal: { id: string; name: string; semanticFingerprint: string };
    }>(page, "POST", goalPath, {
      filterDsl: `event.name eq "${eventName}"`,
      filterDslVersion: 1,
      name: `E2E purchase ${context.runId}`,
    });
    expect(created.status).toBe(201);
    const createdGoal = created.payload.data?.goal;
    expect(createdGoal).toMatchObject({
      name: `E2E purchase ${context.runId}`,
    });
    const goalId = createdGoal?.id || "";
    const firstFingerprint = createdGoal?.semanticFingerprint || "";

    const list = await apiRequest<{ items: Array<{ id: string }> }>(
      page,
      "GET",
      goalPath,
      undefined,
      "no-store",
    );
    expect(list.status).toBe(200);
    expect(list.payload.data?.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: goalId })]),
    );

    const from = now - 4 * 24 * 60 * 60 * 1000;
    const to = now + 60 * 60 * 1000;
    const analyticsPath = (
      operation: string,
      range = { from, to },
      extra = "",
    ) =>
      `/api/private/${operation}?siteId=${encodeURIComponent(siteA?.id || "")}&id=${encodeURIComponent(goalId)}&from=${range.from}&to=${range.to}&timeZone=UTC&goalFingerprint=${encodeURIComponent(firstFingerprint)}${extra}`;
    type GoalSummary = {
      sessions: { total: number; converted: number; conversionRate: number };
      visitors: { total: number; converted: number; conversionRate: number };
    };
    const privateSummary = await apiRequest<{
      goal: unknown;
      summary: GoalSummary;
    }>(page, "GET", analyticsPath("goal-summary"), undefined, "no-store");
    expect(privateSummary.status).toBe(200);
    expect(privateSummary.payload.data?.summary).toBeDefined();

    const route = `/zh/app/${teamA?.slug}/e2e-site-a/goals`;
    const cardSummary = page.waitForResponse(
      (response) =>
        response.url().includes("/api/private/goal-summary") &&
        response.request().method() === "GET",
    );
    const goalsLoaded = page.waitForResponse(
      (response) =>
        response.url().includes("/api/private/goals") &&
        response.request().method() === "GET",
    );
    await page.goto(route, { waitUntil: "domcontentloaded" });
    expect((await goalsLoaded).status()).toBe(200);
    expect((await cardSummary).status()).toBe(200);
    await expect(page.getByText(`E2E purchase ${context.runId}`)).toBeVisible();
    const timeseries = page.waitForResponse(
      (response) =>
        response.url().includes("/api/private/goal-timeseries") &&
        response.request().method() === "GET",
    );
    await page.getByText(`E2E purchase ${context.runId}`).click();
    await expect(page.getByText("转化率", { exact: true })).toBeVisible();
    expect((await timeseries).status()).toBe(200);
    const goalChart = page.locator('[data-goal-series="visitors,sessions"]');
    await expect(goalChart.getByText("访客", { exact: true })).toBeVisible();
    await expect(goalChart.getByText("会话", { exact: true })).toBeVisible();

    const changedRange = await apiRequest<{
      summary: GoalSummary;
    }>(
      page,
      "GET",
      analyticsPath("goal-summary", { from: now - 6 * 60 * 60 * 1000, to }),
      undefined,
      "no-store",
    );
    expect(changedRange.status).toBe(200);
    expect(changedRange.payload.data?.summary).toBeDefined();
    expect(changedRange.payload.data?.summary.sessions.total).not.toBe(
      privateSummary.payload.data?.summary.sessions.total,
    );
    const changedTimeseries = await apiRequest<unknown>(
      page,
      "GET",
      analyticsPath("goal-timeseries", {
        from: now - 6 * 60 * 60 * 1000,
        to,
      }) + "&interval=hour",
      undefined,
      "no-store",
    );
    expect(changedTimeseries.status).toBe(200);
    const edited = await apiRequest<{
      goal: { semanticFingerprint: string; filterDsl: string };
    }>(page, "PATCH", `${goalPath}&id=${encodeURIComponent(goalId)}`, {
      filterDsl: `event.name eq "${eventName}" AND event.payload("/plan") eq "pro"`,
      filterDslVersion: 1,
    });
    expect(edited.status).toBe(200);
    expect(edited.payload.data?.goal.filterDsl).toContain("/plan");
    expect(edited.payload.data?.goal.semanticFingerprint).not.toBe(
      firstFingerprint,
    );

    const apiV1Summary = await apiV1Request<{ summary: GoalSummary }>(
      page,
      "POST",
      `/api/v1/sites/${encodeURIComponent(siteA?.id || "")}/analytics/goals/summary`,
      analyticsKey || "",
      {
        goalId,
        timeRange: absoluteTimeRange(from, to),
        filter: null,
      },
    );
    expect(apiV1Summary.status).toBe(200);
    expect(apiV1Summary.payload.data?.summary).toEqual(
      privateSummary.payload.data?.summary,
    );
    const apiV1Timeseries = await apiV1Request<{
      timeseries: Array<{ visitors: { converted: number } }>;
    }>(
      page,
      "POST",
      `/api/v1/sites/${encodeURIComponent(siteA?.id || "")}/analytics/goals/timeseries`,
      analyticsKey || "",
      {
        goalId,
        interval: "day",
        timeRange: absoluteTimeRange(from, to),
        filter: null,
      },
    );
    expect(apiV1Timeseries.status).toBe(200);
    const bucketConvertedVisitors =
      apiV1Timeseries.payload.data?.timeseries.reduce(
        (sum, point) => sum + point.visitors.converted,
        0,
      ) ?? 0;
    expect(bucketConvertedVisitors).toBeGreaterThan(
      apiV1Summary.payload.data?.summary.visitors.converted ?? 0,
    );

    await signIn(page, "member-a", memberAPassword);
    await page.goto(route, { waitUntil: "domcontentloaded" });
    await expect(page.getByText(`E2E purchase ${context.runId}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "新建目标" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "编辑" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "删除" })).toHaveCount(0);

    await signIn(page, "owner-a", ownerAPassword);
    const deleted = await apiRequest<unknown>(
      page,
      "DELETE",
      `${goalPath}&id=${encodeURIComponent(goalId)}`,
    );
    expect(deleted.status).toBe(200);
  });

  test("33. mobile time drawer keeps interval labels untruncated and custom date picker within viewport", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const teamA = seed.teams.teamA;
    expect(teamA).toBeDefined();

    await signIn(page, "owner-a", ownerAPassword);
    const route = `/en/app/${teamA?.slug}/e2e-site-a`;
    await page.goto(route, { waitUntil: "load" });
    // The server already renders the Time button. Clicks before hydration are
    // lost, and the load event does not wait for it.
    await expect(
      page.locator("[data-page-transition]").first(),
    ).toHaveAttribute("data-page-transition-ready", "true", {
      timeout: 20_000,
    });

    const mobileViewports = [
      { width: 320, height: 568 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
    ];
    const intervalLabels = ["Minute", "Hour", "Day", "Week", "Month"];

    for (const viewport of mobileViewports) {
      await page.setViewportSize(viewport);
      const timeButton = page.getByRole("button", {
        name: "Time",
        exact: true,
      });
      await expect(timeButton).toBeVisible();

      const pageOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(
        pageOverflow,
        `page overflow at ${viewport.width}x${viewport.height}`,
      ).toBe(true);

      await timeButton.click();
      const timeDrawer = page.locator('[data-slot="drawer-content"]').filter({
        has: page.getByRole("button", { name: "Custom Range", exact: true }),
      });
      await expect(timeDrawer).toBeVisible();

      for (const label of intervalLabels) {
        const labelSpan = timeDrawer
          .getByRole("button", { name: label, exact: true })
          .locator("span")
          .first();
        await expect(labelSpan).toBeVisible();
        const fits = await labelSpan.evaluate(
          (el) => el.scrollWidth <= el.clientWidth,
        );
        expect(
          fits,
          `interval "${label}" truncated at ${viewport.width}x${viewport.height}`,
        ).toBe(true);
      }

      await timeDrawer
        .getByRole("button", { name: "Custom Range", exact: true })
        .click();

      const customDrawer = page.locator('[data-slot="drawer-content"]').filter({
        has: page.getByRole("button", {
          name: "Apply date range",
          exact: true,
        }),
      });
      await expect(customDrawer).toBeVisible();
      await expect(
        customDrawer.locator('[data-slot="calendar"] table'),
      ).toHaveCount(1);

      const applyButton = customDrawer.getByRole("button", {
        name: "Apply date range",
        exact: true,
      });
      const closeButton = customDrawer.getByRole("button", {
        name: "Close",
        exact: true,
      });
      await expect(applyButton).toBeVisible();
      await expect(closeButton).toBeVisible();
      // The drawer slides in from below the viewport. Measure it at rest.
      await customDrawer.evaluate(async (drawer) => {
        await Promise.all(
          drawer.getAnimations().map((animation) => animation.finished),
        );
      });

      for (const [name, locator] of [
        ["customDrawer", customDrawer],
        ["applyButton", applyButton],
        ["closeButton", closeButton],
      ] as const) {
        const box = await locator.boundingBox();
        expect(
          box,
          `${name} boundingBox at ${viewport.width}x${viewport.height}`,
        ).not.toBeNull();
        if (!box) continue;
        expect(box.x, `${name}.x`).toBeGreaterThanOrEqual(-1);
        expect(box.y, `${name}.y`).toBeGreaterThanOrEqual(-1);
        expect(box.x + box.width, `${name}.right`).toBeLessThanOrEqual(
          viewport.width + 1,
        );
        expect(box.y + box.height, `${name}.bottom`).toBeLessThanOrEqual(
          viewport.height + 1,
        );
      }

      await closeButton.click();
      await expect(customDrawer).toBeHidden();
    }

    await page.setViewportSize({ width: 1024, height: 768 });
    const desktopRangeTrigger = page
      .locator('button[aria-haspopup="menu"]')
      .filter({
        hasText:
          /30m|1h|Today|Yesterday|This Week|This Month|This Year|Last 24 hours|Last 7 days|Last 30 days|Last 90 days|Last 6 months|Last 12 months|Custom Range/,
      })
      .first();
    await expect(desktopRangeTrigger).toBeVisible();
    await desktopRangeTrigger.click();
    await page
      .getByRole("menuitemradio", { name: "Custom Range", exact: true })
      .click();

    const customDialog = page.locator('[data-slot="dialog-content"]').filter({
      has: page.getByRole("button", {
        name: "Apply date range",
        exact: true,
      }),
    });
    await expect(customDialog).toBeVisible();
    await expect(
      customDialog.locator('[data-slot="calendar"] table'),
    ).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(customDialog).toBeHidden();
  });
}

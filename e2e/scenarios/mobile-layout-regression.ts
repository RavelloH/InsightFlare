import { expect, type Page, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn, waitForCollectResponse } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const MOBILE_VIEWPORTS = [
  { height: 568, width: 320 },
  { height: 667, width: 375 },
  { height: 844, width: 390 },
] as const;

async function assertNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Expected no horizontal overflow at ${metrics.innerWidth}px`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

async function assertTimelineMetadataLayout(
  page: Page,
  options: { requireSessionId: boolean },
) {
  const result = await page.evaluate((requireSessionId) => {
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-slot="card"][data-size="sm"]',
      ),
    );
    const timelineCards = cards.filter((card) =>
      Boolean(card.querySelector("p.font-mono")),
    );
    const failures: string[] = [];
    let sessionIdCount = 0;
    let sincePreviousCount = 0;

    for (const [index, card] of timelineCards.entries()) {
      const cardRect = card.getBoundingClientRect();
      const timestampEl = card.querySelector<HTMLElement>("p.font-mono");
      const metaColumn = timestampEl?.parentElement ?? null;
      if (!metaColumn) {
        failures.push(`card[${index}]: missing metadata column`);
        continue;
      }

      const metaRect = metaColumn.getBoundingClientRect();
      if (metaColumn.scrollHeight > metaColumn.clientHeight + 1) {
        failures.push(
          `card[${index}]: vertical clipping (scrollHeight=${metaColumn.scrollHeight} > clientHeight=${metaColumn.clientHeight})`,
        );
      }
      if (metaColumn.scrollWidth > metaColumn.clientWidth + 1) {
        failures.push(
          `card[${index}]: horizontal overflow in metadata column (scrollWidth=${metaColumn.scrollWidth} > clientWidth=${metaColumn.clientWidth})`,
        );
      }
      if (metaRect.right > cardRect.right + 1) {
        failures.push(
          `card[${index}]: metadata column exceeds card right edge (${metaRect.right} > ${cardRect.right})`,
        );
      }

      const sessionButton = metaColumn.querySelector<HTMLElement>("button, a");
      if (sessionButton) {
        sessionIdCount += 1;
        const btnRect = sessionButton.getBoundingClientRect();
        if (btnRect.right > cardRect.right + 1) {
          failures.push(
            `card[${index}]: Session ID control overflows card (${btnRect.right} > ${cardRect.right})`,
          );
        }
        if (!sessionButton.getAttribute("title")) {
          failures.push(`card[${index}]: Session ID control missing title`);
        }
      }

      const sincePreviousEl = Array.from(
        metaColumn.querySelectorAll<HTMLElement>("span[title], p[title]"),
      ).find((el) => el.textContent?.includes("Since previous:"));
      if (sincePreviousEl) {
        sincePreviousCount += 1;
        const spRect = sincePreviousEl.getBoundingClientRect();
        if (spRect.right > cardRect.right + 1) {
          failures.push(
            `card[${index}]: Since previous overflows card (${spRect.right} > ${cardRect.right})`,
          );
        }
      }
    }

    if (requireSessionId && sessionIdCount === 0) {
      failures.push("Expected at least one Session ID row in visitor timeline");
    }

    return {
      cardCount: timelineCards.length,
      failures,
      sessionIdCount,
      sincePreviousCount,
    };
  }, options.requireSessionId);

  expect(result.cardCount).toBeGreaterThanOrEqual(2);
  expect(result.sincePreviousCount).toBeGreaterThanOrEqual(1);
  expect(result.failures).toEqual([]);
}

/**
 * Verifies mobile layout integrity across 320x568, 375x667, and 390x844
 * viewports for Visitor Detail timeline rows, Session Detail timeline rows,
 * and the Request Observability map header.
 */
export function registerMobileLayoutRegressionScenario(context: E2eContext) {
  test("mobile layout regression: timeline rows and observability header avoid clipping and overlap", async ({
    browser,
    page,
  }) => {
    test.setTimeout(120_000);

    await signIn(page, "admin", context.adminPassword);

    const owner = await apiRequest<{ team: { id: string; slug: string } }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        email: "mobile-layout-owner@example.test",
        name: "Mobile Layout Owner",
        password: "mobile-layout-password-1",
        systemRole: "user",
        teamName: "Mobile Layout Team",
        teamSlug: "mobile-layout-team",
        username: "mobile-layout-owner",
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const team = owner.payload.data!.team;

    const site = await apiRequest<{ id: string; projectSlug: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        domain: "mobile-layout.example.test",
        name: "Mobile Layout Site",
        publicEnabled: false,
        teamId: team.id,
      },
    );
    expect(site.status, JSON.stringify(site.payload)).toBe(200);
    const siteId = site.payload.data!.id;
    const siteSlug = site.payload.data!.projectSlug;

    const configResponse = await apiRequest(
      page,
      "POST",
      "/api/private/admin/site-config",
      {
        config: { domainWhitelist: ["127.0.0.1"] },
        siteId,
      },
    );
    expect(configResponse.status).toBe(200);

    // The self-hosted image keeps these observations itself: nothing to set.
    if (process.env.INSIGHTFLARE_E2E_SELF_HOSTED !== "1") {
      const analyticsEngineConfig = await apiRequest(
        page,
        "PATCH",
        "/api/private/admin/analytics-engine-config",
        {
          accountId: "0123456789abcdef0123456789abcdef",
          apiToken: "e2e-cloudflare-token",
        },
      );
      expect(analyticsEngineConfig.status).toBe(200);
    }

    // Generate a multi-event visit so both Session ID and Since previous rows render.
    const visitorContext = await browser.newContext();
    const visitorPage = await visitorContext.newPage();

    try {
      const firstPageview = waitForCollectResponse(visitorPage, {
        kind: "pageview",
        pathname: "/",
      });
      await visitorPage.goto(
        `${context.testSiteURL}/?siteId=${encodeURIComponent(siteId)}`,
        { waitUntil: "domcontentloaded" },
      );
      expect((await firstPageview).status()).toBe(204);

      await visitorPage.waitForTimeout(1100);
      const signupEvent = waitForCollectResponse(visitorPage, {
        kind: "event",
        name: "signup_clicked",
        pathname: "/",
      });
      await visitorPage.locator("#signup").click();
      expect((await signupEvent).status()).toBe(204);

      await visitorPage.waitForTimeout(1100);
      const spaPageview = waitForCollectResponse(visitorPage, {
        kind: "pageview",
        pathname: "/spa/checkout",
      });
      await visitorPage.locator("#spa-route").click();
      expect((await spaPageview).status()).toBe(204);
    } finally {
      await visitorContext.close();
    }

    await context.flushSite(page, siteId);

    const sessionsResponse = await apiRequest<{
      items: Array<{ sessionId: string; visitorId: string }>;
    }>(
      page,
      "GET",
      context.siteQueryPath(siteId, "sessions"),
      undefined,
      "no-store",
    );
    expect(
      sessionsResponse.status,
      JSON.stringify(sessionsResponse.payload),
    ).toBe(200);
    const persistedSession = sessionsResponse.payload.data?.items?.[0];
    const visitorId = persistedSession?.visitorId ?? "";
    const sessionId = persistedSession?.sessionId ?? "";
    expect(visitorId).toBeTruthy();
    expect(sessionId).toBeTruthy();

    for (const viewport of MOBILE_VIEWPORTS) {
      await page.setViewportSize(viewport);

      // 1. Visitor Detail timeline drawer
      await page.goto(
        `/en/app/${team.slug}/${siteSlug}/visitors?detail=${encodeURIComponent(visitorId)}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(
        page.getByText("Visit details", { exact: true }).first(),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.locator('[data-slot="card"][data-size="sm"] p.font-mono').first(),
      ).toBeVisible({ timeout: 15_000 });
      await assertNoHorizontalOverflow(page);
      await assertTimelineMetadataLayout(page, { requireSessionId: true });

      // 2. Session Detail timeline drawer
      await page.goto(
        `/en/app/${team.slug}/${siteSlug}/sessions?detail=${encodeURIComponent(sessionId)}`,
        { waitUntil: "domcontentloaded" },
      );
      await expect(
        page.getByText("Visit details", { exact: true }).first(),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.locator('[data-slot="card"][data-size="sm"] p.font-mono').first(),
      ).toBeVisible({ timeout: 15_000 });
      await assertNoHorizontalOverflow(page);
      await assertTimelineMetadataLayout(page, { requireSessionId: false });

      // 3. Request Observability header
      await page.goto("/en/app/manage/request-observation", {
        waitUntil: "domcontentloaded",
      });
      const heading = page.locator("h1").first();
      const refreshButton = page.getByRole("button", { name: "Refresh" });
      await expect(heading).toBeVisible({ timeout: 15_000 });
      await expect(refreshButton).toBeVisible({ timeout: 15_000 });
      await assertNoHorizontalOverflow(page);

      const headerMetrics = await page.evaluate(() => {
        const h1 = document.querySelector("h1");
        const buttons = Array.from(document.querySelectorAll("button"));
        const refreshBtn = buttons.find(
          (button) => button.textContent?.trim() === "Refresh",
        );
        if (!h1 || !refreshBtn) {
          return null;
        }
        const h1Rect = h1.getBoundingClientRect();
        const btnRect = refreshBtn.getBoundingClientRect();
        const overlapWidth = Math.max(
          0,
          Math.min(h1Rect.right, btnRect.right) -
            Math.max(h1Rect.left, btnRect.left),
        );
        const overlapHeight = Math.max(
          0,
          Math.min(h1Rect.bottom, btnRect.bottom) -
            Math.max(h1Rect.top, btnRect.top),
        );
        return {
          btnLeft: btnRect.left,
          btnRight: btnRect.right,
          h1Left: h1Rect.left,
          h1Right: h1Rect.right,
          innerWidth: window.innerWidth,
          overlapArea: overlapWidth * overlapHeight,
        };
      });

      expect(headerMetrics).not.toBeNull();
      expect(
        headerMetrics!.overlapArea,
        `Expected zero h1/Refresh overlap at ${viewport.width}x${viewport.height}`,
      ).toBe(0);
      expect(headerMetrics!.h1Left).toBeGreaterThanOrEqual(0);
      expect(headerMetrics!.h1Right).toBeLessThanOrEqual(viewport.width + 1);
      expect(headerMetrics!.btnLeft).toBeGreaterThanOrEqual(0);
      expect(headerMetrics!.btnRight).toBeLessThanOrEqual(viewport.width + 1);
    }
  });
}

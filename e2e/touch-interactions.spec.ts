import { expect, type Page, test } from "@playwright/test";

const MOBILE_TOUCH_VIEWPORT = { width: 375, height: 667 };
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };

async function openDemoSiteSection(
  page: Page,
  section: "overview" | "referrers" | "performance",
): Promise<string> {
  await page.goto("/en/app", { waitUntil: "domcontentloaded" });
  // Wait for an actual site card link under <main> (excluding /inbox and /dashboards/*)
  const siteLink = page
    .locator(
      'main a[href^="/en/app/"]:not([href="/en/app/inbox"]):not([href^="/en/app/dashboards/"])',
    )
    .first();
  await expect(siteLink).toBeVisible({ timeout: 30_000 });

  const currentUrl = new URL(page.url());
  const currentSegments = currentUrl.pathname.split("/").filter(Boolean);
  let base: string | null = null;
  if (
    currentSegments.length >= 4 &&
    currentSegments[0] === "en" &&
    currentSegments[1] === "app"
  ) {
    base = `/${currentSegments[0]}/${currentSegments[1]}/${currentSegments[2]}/${currentSegments[3]}`;
  } else {
    const hrefs = await page
      .locator('main a[href^="/en/app/"]')
      .evaluateAll((links) =>
        links.map((a) => a.getAttribute("href") ?? "").filter(Boolean),
      );
    const siteHref = hrefs.find((href) => {
      const segs = new URL(href, "http://localhost").pathname
        .split("/")
        .filter(Boolean);
      return (
        segs.length >= 4 &&
        segs[0] === "en" &&
        segs[1] === "app" &&
        segs[2] !== "dashboards"
      );
    });
    expect(
      siteHref,
      `No site link found in ${JSON.stringify(hrefs)}`,
    ).toBeTruthy();
    const segs = new URL(siteHref!, "http://localhost").pathname
      .split("/")
      .filter(Boolean);
    base = `/${segs[0]}/${segs[1]}/${segs[2]}/${segs[3]}`;
  }

  const target = section === "overview" ? base : `${base}/${section}`;
  if (currentUrl.pathname !== target) {
    await page.goto(target, { waitUntil: "domcontentloaded" });
  }
  return base;
}

async function inspectRowActions(page: Page) {
  return page.evaluate(() => {
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>(
        'tr.group\\/row [role="button"][aria-label]',
      ),
    ).filter((el) => {
      const label = el.getAttribute("aria-label") ?? "";
      return label.startsWith("Open:") || label === "Search";
    });
    return buttons.map((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        ariaLabel: el.getAttribute("aria-label") ?? "",
        opacity: style.opacity,
        width: rect.width,
        height: rect.height,
      };
    });
  });
}

test.describe("Touch row actions, health map, and analytics tooltips", () => {
  test("touch (375x667): Overview and Referrers row actions are visible, >=24x24px, and do not toggle row filters", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      locale: "en-US",
      viewport: MOBILE_TOUCH_VIEWPORT,
    });
    const page = await context.newPage();

    try {
      await page.addInitScript(() => {
        (window as unknown as { __openedUrls?: string[] }).__openedUrls = [];
        window.open = ((url?: string | URL) => {
          (window as unknown as { __openedUrls?: string[] }).__openedUrls?.push(
            String(url ?? ""),
          );
          return null;
        }) as typeof window.open;
      });

      const siteBase = await openDemoSiteSection(page, "overview");
      const overviewAction = page
        .locator('tr.group\\/row [role="button"][aria-label^="Open:"]')
        .first();
      await expect(overviewAction).toBeVisible({ timeout: 30_000 });

      const overviewMetrics = await inspectRowActions(page);
      expect(overviewMetrics.length).toBeGreaterThan(0);
      for (const action of overviewMetrics) {
        expect(action.opacity, action.ariaLabel).toBe("1");
        expect(
          action.width,
          `${action.ariaLabel} width`,
        ).toBeGreaterThanOrEqual(24);
        expect(
          action.height,
          `${action.ariaLabel} height`,
        ).toBeGreaterThanOrEqual(24);
      }

      const urlBeforeOverviewTap = page.url();
      await overviewAction.tap();
      const openedAfterOverview = await page.evaluate(
        () =>
          (window as unknown as { __openedUrls?: string[] }).__openedUrls ?? [],
      );
      expect(openedAfterOverview.length).toBe(1);
      expect(page.url()).toBe(urlBeforeOverviewTap);

      // Navigate to Referrers and verify row actions
      await page.goto(`${siteBase}/referrers`, {
        waitUntil: "domcontentloaded",
      });
      const referrerAction = page
        .locator('tr.group\\/row [role="button"][aria-label^="Open:"]')
        .first();
      await expect(referrerAction).toBeVisible({ timeout: 30_000 });

      const referrerMetrics = await inspectRowActions(page);
      expect(referrerMetrics.length).toBeGreaterThan(0);
      for (const action of referrerMetrics) {
        expect(action.opacity, action.ariaLabel).toBe("1");
        expect(
          action.width,
          `${action.ariaLabel} width`,
        ).toBeGreaterThanOrEqual(24);
        expect(
          action.height,
          `${action.ariaLabel} height`,
        ).toBeGreaterThanOrEqual(24);
      }

      const urlBeforeReferrerTap = page.url();
      await referrerAction.tap();
      const openedAfterReferrer = await page.evaluate(
        () =>
          (window as unknown as { __openedUrls?: string[] }).__openedUrls ?? [],
      );
      expect(openedAfterReferrer.length).toBe(1);
      expect(page.url()).toBe(urlBeforeReferrerTap);
    } finally {
      await context.close();
    }
  });

  test("touch (375x667): Performance health map supports country tap, background dismiss, and Escape dismiss", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      locale: "en-US",
      viewport: MOBILE_TOUCH_VIEWPORT,
    });
    const page = await context.newPage();

    try {
      await openDemoSiteSection(page, "performance");
      const mapSvg = page.locator('svg[role="img"]').first();
      await expect(mapSvg).toBeVisible({ timeout: 30_000 });

      const countryPaths = mapSvg.locator('path[role="button"][tabindex="0"]');
      await expect(countryPaths.first()).toBeVisible({ timeout: 30_000 });

      // Scroll map into view and locate a country <path> with an interior hit-test point
      await mapSvg.scrollIntoViewIfNeeded();
      const hitTarget = await countryPaths.evaluateAll((paths) => {
        for (let idx = 0; idx < paths.length; idx++) {
          const p = paths[idx];
          const rect = p.getBoundingClientRect();
          if (rect.width < 12 || rect.height < 12) continue;
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (document.elementFromPoint(cx, cy) === p) {
            return {
              index: idx,
              label: p.getAttribute("aria-label") ?? "",
              x: cx,
              y: cy,
            };
          }
        }
        return null;
      });
      expect(hitTarget).toBeTruthy();

      await page.touchscreen.tap(hitTarget!.x, hitTarget!.y);

      const toolbar = page.locator("[data-performance-country-toolbar]");
      await expect(toolbar).toBeVisible({ timeout: 10_000 });
      await expect(toolbar).toContainText(hitTarget!.label);
      await expect(toolbar).toContainText(/Samples/i);
      await expect(toolbar).toContainText(/Score/i);

      // Tap map background (top-left corner of the SVG rect) to dismiss
      const mapBox = await mapSvg.boundingBox();
      expect(mapBox).toBeTruthy();
      await page.touchscreen.tap(mapBox!.x + 4, mapBox!.y + 4);
      await expect(toolbar).toHaveCount(0, { timeout: 10_000 });

      // Tap country again, then dismiss with Escape
      await page.touchscreen.tap(hitTarget!.x, hitTarget!.y);
      await expect(toolbar).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(toolbar).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await context.close();
    }
  });

  test("touch (375x667) & keyboard: AnalyticsTooltipTarget opens on tap/focus and closes on outside tap or Escape", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      hasTouch: true,
      isMobile: true,
      locale: "en-US",
      viewport: MOBILE_TOUCH_VIEWPORT,
    });
    const page = await context.newPage();

    try {
      await page.goto("/en/ui/analytics-tooltip", {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.locator('[data-ui-preview-ready="true"]').first(),
      ).toBeVisible({ timeout: 30_000 });
      const target = page.locator("[data-analytics-tooltip-group]").first();
      await expect(target).toBeVisible({ timeout: 30_000 });
      const tooltipContent = page
        .locator("[data-analytics-tooltip-content]")
        .first();

      // Tap to open
      await target.tap();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await expect(tooltipContent).toContainText("sample analytics detail");

      // Tap outside (on the page heading, away from the header menu button) to close
      await page.getByRole("heading", { name: "Analytics tooltip" }).tap();
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });

      // Tap to open again, then tap the same target to toggle closed
      await target.tap();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await target.tap();
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });

      // Focus a target to open, Escape to close
      const secondTarget = page
        .locator("[data-analytics-tooltip-group]")
        .nth(1);
      await secondTarget.focus();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });
    } finally {
      await context.close();
    }
  });

  test("desktop fine-pointer (1280x800): Overview and Referrers row actions stay hidden until hover or keyboard focus", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      hasTouch: false,
      isMobile: false,
      locale: "en-US",
      viewport: DESKTOP_VIEWPORT,
    });
    const page = await context.newPage();

    try {
      const siteBase = await openDemoSiteSection(page, "overview");
      const firstRow = page
        .locator('tr.group\\/row:has([role="button"][aria-label^="Open:"])')
        .first();
      await expect(firstRow).toBeVisible({ timeout: 30_000 });
      const actionButton = firstRow
        .locator('[role="button"][aria-label^="Open:"]')
        .first();

      // Hidden at rest on desktop fine pointer
      await expect(actionButton).toHaveCSS("opacity", "0");

      // Visible on row hover
      await firstRow.hover();
      await expect(actionButton).toHaveCSS("opacity", "1");

      // Hidden again when moving pointer away
      await page.mouse.move(10, 10);
      await expect(actionButton).toHaveCSS("opacity", "0");

      // Visible on keyboard focus
      await actionButton.focus();
      await expect(actionButton).toHaveCSS("opacity", "1");

      // Also verify Referrers hidden at rest on desktop fine pointer
      await page.goto(`${siteBase}/referrers`, {
        waitUntil: "domcontentloaded",
      });
      const referrerRow = page
        .locator('tr.group\\/row:has([role="button"][aria-label^="Open:"])')
        .first();
      await expect(referrerRow).toBeVisible({ timeout: 30_000 });
      const referrerButton = referrerRow
        .locator('[role="button"][aria-label^="Open:"]')
        .first();
      await expect(referrerButton).toHaveCSS("opacity", "0");
      await referrerRow.hover();
      await expect(referrerButton).toHaveCSS("opacity", "1");
    } finally {
      await context.close();
    }
  });
});

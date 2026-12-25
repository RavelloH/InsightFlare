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

  test("touch (375x667) & keyboard: Performance health map uses role=group with roving tabindex, tap/keyboard controls, and refreshes selected country on range change", async ({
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
      const mapSvg = page
        .getByRole("group", { name: /Country and Region Health/i })
        .first();
      await expect(mapSvg).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('svg[role="img"]')).toHaveCount(0);

      // Roving tabindex: exactly one country path is in the Tab sequence
      const rovingStops = mapSvg.locator('path[role="button"][tabindex="0"]');
      await expect(rovingStops).toHaveCount(1, { timeout: 30_000 });
      const countryPaths = mapSvg.locator('path[role="button"]');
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

      // Keyboard: focus the roving target, ArrowRight to another country, Enter to select, Tab to Close, Escape to dismiss
      const initialStop = rovingStops.first();
      await initialStop.focus();
      const firstLabel = await initialStop.getAttribute("aria-label");
      expect(firstLabel).toBeTruthy();
      await expect(toolbar).toBeVisible({ timeout: 10_000 });
      await expect(toolbar).toContainText(firstLabel!);

      await page.keyboard.press("ArrowRight");
      const focusedAfterArrow = await page.evaluate(() => ({
        tag: document.activeElement?.tagName.toLowerCase() ?? "",
        role: document.activeElement?.getAttribute("role") ?? "",
        label: document.activeElement?.getAttribute("aria-label") ?? "",
      }));
      expect(focusedAfterArrow.tag).toBe("path");
      expect(focusedAfterArrow.role).toBe("button");
      expect(focusedAfterArrow.label).toBeTruthy();
      expect(focusedAfterArrow.label).not.toBe(firstLabel);
      await expect(toolbar).toContainText(focusedAfterArrow.label);

      // Pin selection with Enter and verify Tab moves to the toolbar Close button
      await page.keyboard.press("Enter");
      const selectedPath = mapSvg.locator(
        `path[role="button"][aria-label="${focusedAfterArrow.label}"]`,
      );
      await expect(selectedPath).toHaveAttribute("aria-pressed", "true");

      await page.keyboard.press("Tab");
      const activeAfterTab = await page.evaluate(() => ({
        tag: document.activeElement?.tagName.toLowerCase() ?? "",
        label: document.activeElement?.getAttribute("aria-label") ?? "",
      }));
      expect(activeAfterTab.tag).toBe("button");
      expect(activeAfterTab.label).toMatch(/close/i);

      // Keep the country selected while changing the time range via the Time picker so countryMap refreshes
      const toolbarTextBeforeRefresh = await toolbar.innerText();
      const timeButton = page.getByRole("button", { name: /^Time$/i }).first();
      await timeButton.click();
      const last24HoursOption = page
        .getByRole("menuitem", { name: /Last 24 hours|24 hours/i })
        .or(page.getByRole("button", { name: /Last 24 hours|24 hours/i }))
        .or(page.getByRole("option", { name: /Last 24 hours|24 hours/i }))
        .first();
      await expect(last24HoursOption).toBeVisible({ timeout: 10_000 });
      await last24HoursOption.click();

      // Wait for refreshed map and verify the selected country stays selected with updated derived data
      await expect(selectedPath).toHaveAttribute("aria-pressed", "true", {
        timeout: 15_000,
      });
      await expect(toolbar).toBeVisible({ timeout: 10_000 });
      await expect(toolbar).toContainText(focusedAfterArrow.label);
      await expect
        .poll(() => toolbar.innerText(), { timeout: 15_000 })
        .not.toBe(toolbarTextBeforeRefresh);

      // Escape dismisses the pinned selection
      await page.keyboard.press("Escape");
      await expect(toolbar).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await context.close();
    }
  });

  test("touch (375x667) & keyboard: AnalyticsTooltipTarget preserves interactive child focus and supports Tab, keyboard, and pointer flows", async ({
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
      // 1. Plain-text focusable targets on /en/ui/analytics-tooltip: tap, outside tap, toggle, genuine Tab sequence, Escape
      await page.goto("/en/ui/analytics-tooltip", {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.locator('[data-ui-preview-ready="true"]').first(),
      ).toBeVisible({ timeout: 30_000 });
      const targets = page.locator("[data-analytics-tooltip-group]");
      const firstTarget = targets.first();
      await expect(firstTarget).toBeVisible({ timeout: 30_000 });
      const tooltipContent = page
        .locator("[data-analytics-tooltip-content]")
        .first();

      // Tap to open
      await firstTarget.tap();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await expect(tooltipContent).toContainText("14:32:08.221");

      // Tap outside (on the page heading, away from the header menu button) to close
      await page.getByRole("heading", { name: "Analytics tooltip" }).tap();
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });

      // Tap to open again, then tap the same target to toggle closed
      await firstTarget.tap();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await firstTarget.tap();
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });

      // Move focus off firstTarget, then verify genuine Tab sequence across plain-text focusable targets
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
      await firstTarget.focus();
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await expect(tooltipContent).toContainText("14:32:08.221");

      await page.keyboard.press("Tab");
      const secondFocusedText = await page.evaluate(
        () => document.activeElement?.textContent?.trim() ?? "",
      );
      expect(secondFocusedText).toBe("GET /pricing");
      await expect(tooltipContent).toBeVisible({ timeout: 10_000 });
      await expect(tooltipContent).toContainText("GET /pricing");

      await page.keyboard.press("Tab");
      const thirdFocusedText = await page.evaluate(
        () => document.activeElement?.textContent?.trim() ?? "",
      );
      expect(thirdFocusedText).toBe("visitor-1042");
      await expect(tooltipContent).toContainText("visitor-1042");

      await page.keyboard.press("Escape");
      await expect(tooltipContent).not.toBeVisible({ timeout: 10_000 });
    } finally {
      await context.close();
    }
  });

  test("desktop keyboard & pointer (1280x800): RetentionMatrix keeps focus on cell buttons without redundant wrapper stops", async ({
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
      await page.goto("/en/ui/retention", {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.locator('[data-ui-preview-ready="true"]').first(),
      ).toBeVisible({ timeout: 30_000 });

      const retentionSection = page
        .locator('[data-ui-preview-ready="true"]')
        .first();
      // Wrapper spans around retention cells must NOT carry tabindex
      await expect(
        retentionSection.locator("[data-analytics-tooltip-group][tabindex]"),
      ).toHaveCount(0);

      const cellButtons = retentionSection.locator("tbody td button");
      await expect(cellButtons.first()).toBeVisible({ timeout: 15_000 });

      // Focus first cell button and Tab through consecutive cells: every stop must be a named <button>
      await cellButtons.first().focus();
      const retentionTooltip = page
        .locator("[data-analytics-tooltip-content]")
        .first();
      await expect(retentionTooltip).toBeVisible({ timeout: 10_000 });

      const firstStop = await page.evaluate(() => ({
        tag: document.activeElement?.tagName.toLowerCase() ?? "",
        label: document.activeElement?.getAttribute("aria-label") ?? "",
      }));
      expect(firstStop.tag).toBe("button");
      expect(firstStop.label.length).toBeGreaterThan(0);

      await page.keyboard.press("Tab");
      const secondStop = await page.evaluate(() => ({
        tag: document.activeElement?.tagName.toLowerCase() ?? "",
        label: document.activeElement?.getAttribute("aria-label") ?? "",
      }));
      expect(secondStop.tag).toBe("button");
      expect(secondStop.label.length).toBeGreaterThan(0);
      expect(secondStop.label).not.toBe(firstStop.label);
      await expect(retentionTooltip).toBeVisible({ timeout: 10_000 });

      await page.keyboard.press("Escape");
      await expect(retentionTooltip).not.toBeVisible({ timeout: 10_000 });

      // Pointer hover opens tooltip, pointer click pins/toggles it closed
      const targetCell = cellButtons.nth(1);
      await targetCell.scrollIntoViewIfNeeded();
      await targetCell.hover();
      await expect(retentionTooltip).toBeVisible({ timeout: 10_000 });
      await targetCell.click();
      await expect(retentionTooltip).toBeVisible({ timeout: 10_000 });
      await targetCell.click();
      await expect(retentionTooltip).not.toBeVisible({ timeout: 10_000 });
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

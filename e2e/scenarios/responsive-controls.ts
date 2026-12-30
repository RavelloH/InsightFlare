import { expect, type Page, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const RESPONSIVE_OWNER = {
  username: "responsive-controls-owner",
  password: "responsive-controls-owner-1",
};

const MOBILE_VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
] as const;

const WIDE_VIEWPORTS = [
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
] as const;

const MOCK_CANIUSE_INDEX = [
  {
    id: "css-anchor-positioning",
    title: "CSS Anchor Positioning",
    keywords: ["css", "anchor", "positioning"],
  },
  {
    id: "css-container-queries",
    title: "CSS Container Queries",
    keywords: ["css", "container", "queries"],
  },
  {
    id: "css-has",
    title: "CSS :has() relational pseudo-class",
    keywords: ["css", "has", "selector"],
  },
];

const MOCK_CANIUSE_HOT = [
  {
    rank: 1,
    id: "css-anchor-positioning",
    title: "CSS Anchor Positioning",
    score: 95,
    usage: { fully_supported: 68.4, partially_supported: 2.1 },
  },
  {
    rank: 2,
    id: "css-container-queries",
    title: "CSS Container Queries",
    score: 90,
    usage: { fully_supported: 92.5, partially_supported: 0 },
  },
];

const MOCK_CANIUSE_FEATURE_DETAIL = {
  id: "css-anchor-positioning",
  title: "CSS Anchor Positioning",
  description: "Position elements relative to other elements.",
  spec: "https://drafts.csswg.org/css-anchor-position-1/",
  status: "wd",
  categories: ["CSS"],
  links: [],
  notes: "",
  notes_by_num: {},
  usage: { fully_supported: 68.4, partially_supported: 2.1 },
  support: { browsers: [] },
};

async function mockCanIUseCatalog(page: Page) {
  await page.route("https://caniuse.ravelloh.com/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/hot" || pathname === "/hot/") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(MOCK_CANIUSE_HOT),
      });
      return;
    }
    if (pathname === "/trending" || pathname === "/trending/") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([]),
      });
      return;
    }
    if (pathname.startsWith("/feature/")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(MOCK_CANIUSE_FEATURE_DETAIL),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(MOCK_CANIUSE_INDEX),
    });
  });
}

async function measureSelectTrigger(page: Page, triggerSelector: string) {
  return page.evaluate((selector) => {
    const trigger = document.querySelector<HTMLElement>(selector);
    if (!trigger) return null;
    const parent = trigger.parentElement;
    const card = trigger.closest<HTMLElement>('[data-slot="card"]');
    const value = trigger.querySelector<HTMLElement>(
      '[data-slot="select-value"]',
    );
    const chevron = trigger.querySelector("svg");
    const fieldContent = trigger.closest<HTMLElement>(
      '[data-slot="field-content"]',
    );
    const description = fieldContent?.querySelector<HTMLElement>(
      '[data-slot="field-description"]',
    );

    const rect = trigger.getBoundingClientRect();
    const parentRect = parent?.getBoundingClientRect() ?? null;
    const cardRect = card?.getBoundingClientRect() ?? null;
    const chevronRect = chevron?.getBoundingClientRect() ?? null;
    const descRect = description?.getBoundingClientRect() ?? null;
    const valueStyle = value ? window.getComputedStyle(value) : null;

    return {
      viewportWidth: window.innerWidth,
      rect: {
        left: rect.left,
        right: rect.right,
        width: rect.width,
      },
      parentRect: parentRect
        ? {
            left: parentRect.left,
            right: parentRect.right,
            width: parentRect.width,
          }
        : null,
      cardRect: cardRect
        ? {
            left: cardRect.left,
            right: cardRect.right,
            width: cardRect.width,
          }
        : null,
      chevronRect: chevronRect
        ? {
            left: chevronRect.left,
            right: chevronRect.right,
            width: chevronRect.width,
          }
        : null,
      value: value
        ? {
            text: value.textContent?.trim() ?? "",
            clientWidth: value.clientWidth,
            scrollWidth: value.scrollWidth,
            textOverflow: valueStyle?.textOverflow ?? "",
            overflowX: valueStyle?.overflowX ?? "",
          }
        : null,
      descriptionRect: descRect
        ? {
            left: descRect.left,
            right: descRect.right,
            width: descRect.width,
          }
        : null,
    };
  }, triggerSelector);
}

/**
 * Verifies responsive clamping for SelectTrigger + AutoResizer on Account
 * settings and the responsive Feature Compatibility search input on Browsers
 * across mobile (320px-390px) and tablet/desktop (768px-1280px) viewports.
 */
export function registerResponsiveControlsScenario(context: E2eContext) {
  test("clamps account timezone select and stacks browser feature search cleanly on mobile", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    await signIn(page, "admin", context.adminPassword);

    const createdUser = await apiRequest<{
      id: string;
      team: { id: string; slug: string };
    }>(page, "POST", "/api/private/admin/users", {
      email: `${RESPONSIVE_OWNER.username}@example.test`,
      name: "Responsive Controls Owner",
      password: RESPONSIVE_OWNER.password,
      systemRole: "user",
      teamName: "Responsive Controls Team",
      teamSlug: "responsive-controls",
      username: RESPONSIVE_OWNER.username,
    });
    expect(createdUser.status, JSON.stringify(createdUser.payload)).toBe(200);
    const team = createdUser.payload.data!.team;

    const createdSite = await apiRequest<{ id: string; projectSlug: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        teamId: team.id,
        name: "Responsive Site",
        domain: "responsive-controls.example.test",
        publicEnabled: false,
      },
    );
    expect(createdSite.status, JSON.stringify(createdSite.payload)).toBe(200);
    const siteSlug = createdSite.payload.data!.projectSlug;
    expect(siteSlug).toBeTruthy();

    await signIn(page, RESPONSIVE_OWNER.username, RESPONSIVE_OWNER.password);

    // 1. Account settings on mobile viewports (320x568, 375x667, 390x844)
    for (const viewport of MOBILE_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto("/en/app/account", { waitUntil: "domcontentloaded" });
      const tzTrigger = page.locator("#account-timezone-select");
      await expect(tzTrigger).toBeVisible();
      await expect(tzTrigger).toContainText("UTC");
      // The browser preference hydrates and replaces the animated field.
      await expect(async () => {
        await expect(tzTrigger).toBeDisabled({ timeout: 1_000 });
        await tzTrigger.scrollIntoViewIfNeeded({ timeout: 1_000 });
      }).toPass({ timeout: 10_000 });

      const metrics = await measureSelectTrigger(
        page,
        "#account-timezone-select",
      );
      expect(metrics).not.toBeNull();
      expect(metrics!.parentRect).not.toBeNull();
      expect(metrics!.cardRect).not.toBeNull();
      expect(metrics!.chevronRect).not.toBeNull();
      expect(metrics!.value).not.toBeNull();
      expect(metrics!.descriptionRect).not.toBeNull();

      expect(metrics!.rect.right).toBeLessThanOrEqual(
        metrics!.parentRect!.right + 0.5,
      );
      expect(metrics!.rect.right).toBeLessThanOrEqual(
        metrics!.viewportWidth + 0.5,
      );
      expect(metrics!.chevronRect!.width).toBeGreaterThan(0);
      expect(metrics!.chevronRect!.left).toBeGreaterThanOrEqual(
        metrics!.rect.left - 0.5,
      );
      expect(metrics!.chevronRect!.right).toBeLessThanOrEqual(
        metrics!.rect.right + 0.5,
      );
      expect(metrics!.value!.textOverflow).toBe("ellipsis");
      expect(metrics!.value!.overflowX).toBe("hidden");
      expect(metrics!.value!.scrollWidth).toBeGreaterThan(
        metrics!.value!.clientWidth,
      );
      expect(metrics!.descriptionRect!.left).toBeGreaterThanOrEqual(
        metrics!.cardRect!.left - 0.5,
      );
      expect(metrics!.descriptionRect!.right).toBeLessThanOrEqual(
        metrics!.cardRect!.right + 0.5,
      );
    }

    // 2. Browsers Feature Compatibility on mobile viewports (320x568, 375x667, 390x844)
    await mockCanIUseCatalog(page);
    const browsersUrl = `/en/app/${team.slug}/${siteSlug}/browsers`;

    for (const viewport of MOBILE_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(browsersUrl, { waitUntil: "domcontentloaded" });
      const searchInput = page.getByPlaceholder("Search web features...");
      await expect(searchInput).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("Popular Features")).toBeVisible({
        timeout: 15_000,
      });
      await searchInput.scrollIntoViewIfNeeded();

      const mobileLayout = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search web features..."]',
        );
        const card = input?.closest<HTMLElement>('[data-slot="card"]');
        const header = card?.querySelector<HTMLElement>(
          '[data-slot="card-header"]',
        );
        const title = card?.querySelector<HTMLElement>(
          '[data-slot="card-title"]',
        );
        if (!input || !card || !header || !title) return null;

        const inputRect = input.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const headerStyle = window.getComputedStyle(header);
        const headerContentWidth =
          headerRect.width -
          parseFloat(headerStyle.paddingLeft) -
          parseFloat(headerStyle.paddingRight);
        const titleRect = title.getBoundingClientRect();

        return {
          inputRect: {
            left: inputRect.left,
            right: inputRect.right,
            top: inputRect.top,
            width: inputRect.width,
          },
          cardRect: {
            left: cardRect.left,
            right: cardRect.right,
          },
          titleRect: {
            bottom: titleRect.bottom,
          },
          headerContentWidth,
        };
      });

      expect(mobileLayout).not.toBeNull();
      expect(mobileLayout!.inputRect.top).toBeGreaterThanOrEqual(
        mobileLayout!.titleRect.bottom - 1,
      );
      expect(mobileLayout!.inputRect.left).toBeGreaterThanOrEqual(
        mobileLayout!.cardRect.left - 0.5,
      );
      expect(mobileLayout!.inputRect.right).toBeLessThanOrEqual(
        mobileLayout!.cardRect.right + 0.5,
      );
      expect(
        Math.abs(
          mobileLayout!.inputRect.width - mobileLayout!.headerContentWidth,
        ),
      ).toBeLessThanOrEqual(4);

      await searchInput.click();
      await searchInput.fill("css");
      const suggestionButton = page.getByRole("button", {
        name: "CSS :has() relational pseudo-class",
        exact: true,
      });
      await expect(suggestionButton).toBeVisible();

      const dropdownLayout = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search web features..."]',
        );
        const card = input?.closest<HTMLElement>('[data-slot="card"]');
        const dropdown = input?.nextElementSibling as HTMLElement | null;
        if (!input || !card || !dropdown) return null;

        const inputRect = input.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const dropdownRect = dropdown.getBoundingClientRect();
        return {
          inputWidth: inputRect.width,
          dropdownLeft: dropdownRect.left,
          dropdownRight: dropdownRect.right,
          dropdownWidth: dropdownRect.width,
          cardLeft: cardRect.left,
          cardRight: cardRect.right,
        };
      });

      expect(dropdownLayout).not.toBeNull();
      expect(dropdownLayout!.dropdownLeft).toBeGreaterThanOrEqual(
        dropdownLayout!.cardLeft - 0.5,
      );
      expect(dropdownLayout!.dropdownRight).toBeLessThanOrEqual(
        dropdownLayout!.cardRight + 0.5,
      );
      expect(
        Math.abs(dropdownLayout!.dropdownWidth - dropdownLayout!.inputWidth),
      ).toBeLessThanOrEqual(2);
    }

    // 3. Tablet & Desktop checks (768x1024, 1280x800)
    for (const viewport of WIDE_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(browsersUrl, { waitUntil: "domcontentloaded" });
      const searchInput = page.getByPlaceholder("Search web features...");
      await expect(searchInput).toBeVisible({ timeout: 15_000 });

      const wideLayout = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search web features..."]',
        );
        const card = input?.closest<HTMLElement>('[data-slot="card"]');
        const title = card?.querySelector<HTMLElement>(
          '[data-slot="card-title"]',
        );
        if (!input || !card || !title) return null;

        const inputRect = input.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const titleRect = title.getBoundingClientRect();
        return {
          inputLeft: inputRect.left,
          inputRight: inputRect.right,
          inputWidth: inputRect.width,
          titleRight: titleRect.right,
          cardRight: cardRect.right,
        };
      });

      expect(wideLayout).not.toBeNull();
      expect(Math.abs(wideLayout!.inputWidth - 224)).toBeLessThanOrEqual(2);
      expect(wideLayout!.inputLeft).toBeGreaterThanOrEqual(
        wideLayout!.titleRight - 1,
      );
      expect(wideLayout!.inputRight).toBeLessThanOrEqual(
        wideLayout!.cardRight + 0.5,
      );

      await page.goto("/en/app/account", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#account-timezone-select")).toBeVisible();
      for (const selector of [
        "#account-timezone-mode",
        "#account-timezone-select",
      ]) {
        const metrics = await measureSelectTrigger(page, selector);
        expect(metrics).not.toBeNull();
        expect(metrics!.rect.right).toBeLessThanOrEqual(
          metrics!.parentRect!.right + 0.5,
        );
        expect(metrics!.chevronRect!.right).toBeLessThanOrEqual(
          metrics!.rect.right + 0.5,
        );
      }
    }
  });
}

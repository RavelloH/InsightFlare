import { expect, type Locator, type Page, test } from "@playwright/test";

// The gallery renders canonical prop cards, not the old standalone fixture grid.
export async function openUiFixture(
  page: Page,
  component: string,
  prop: string,
  value: string,
): Promise<Locator> {
  await page.goto("/en/ui/" + component + "#" + encodeURIComponent(prop), {
    waitUntil: "domcontentloaded",
  });
  const fixture = getUiFixture(page, prop, value);
  await expect(fixture).toHaveCount(1);
  await expect(fixture).toBeVisible();
  await expect(fixture.locator('[data-ui-preview-ready="true"]')).toHaveCount(
    1,
    { timeout: 30_000 },
  );
  return fixture;
}

export function getUiFixture(page: Page, prop: string, value: string): Locator {
  return page
    .locator("[data-ui-prop-card=" + JSON.stringify(prop) + "]")
    .locator("[data-ui-prop-value=" + JSON.stringify(value) + "]");
}

async function expectRealtimePlotReady(fixture: Locator) {
  const chart = fixture.locator("[data-slot='chart']");
  await expect(chart).toHaveCSS("opacity", "1");
  const curves = chart.locator("path.recharts-area-curve");
  await expect(curves).toHaveCount(2);
  await expect(curves.nth(0)).toBeVisible();
  await expect(curves.nth(1)).toBeVisible();
}

export function registerUiGalleryScenarios(): void {
  test.describe("public UI gallery", () => {
    test("shows a searchable index and stable component fixtures", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      // Check the localized shell before exercising the English fixtures.
      await page.goto("/zh/ui", { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "UI 组件", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("textbox", { name: "搜索 UI 组件" }),
      ).toBeVisible();
      await page.goto("/en/ui", { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "UI Components" }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Button" }).first(),
      ).toBeVisible();
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex,nofollow",
      );

      const search = page.getByRole("textbox", {
        name: "Search UI components",
      });
      await expect(search).toHaveAttribute("data-ui-search-ready", "true", {
        timeout: 30_000,
      });
      await search.fill("goal");
      await expect(
        page.getByRole("link", {
          name: "Goal visualization",
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page
          .locator('[data-sidebar="menu-button"]')
          .filter({ hasText: "Button" }),
      ).toHaveCount(0);
    });

    test("returns 404 for an unknown component slug", async ({ page }) => {
      const response = await page.goto("/en/ui/not-a-component");
      expect(response?.status()).toBe(404);
    });

    test("renders button and input canonical states with keyboard focus", async ({
      page,
    }) => {
      const buttonFixture = await openUiFixture(
        page,
        "button",
        "variant",
        "default",
      );
      const saveButton = buttonFixture.getByRole("button", { name: "Save" });
      await saveButton.focus();
      await expect(saveButton).toBeFocused();

      const disabledFixture = getUiFixture(page, "disabled", "true");
      await expect(
        disabledFixture.getByRole("button", { name: "Save" }),
      ).toBeDisabled();

      const inputFixture = await openUiFixture(
        page,
        "input",
        "aria-invalid",
        "true",
      );
      await expect(inputFixture.locator("input")).toHaveAttribute(
        "aria-invalid",
        "true",
      );
    });

    test("Disclosure has visible hover, pointer and keyboard interaction", async ({
      page,
    }) => {
      const fixture = await openUiFixture(
        page,
        "disclosure",
        "disabled",
        "false",
      );
      const trigger = fixture.getByRole("button", {
        name: "Connection details",
      });
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(trigger).toHaveCSS("cursor", "pointer");
      await page.mouse.move(0, 0);
      const { background, color } = await trigger.evaluate((element) => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, color: style.color };
      });
      await trigger.hover();
      await expect(trigger).not.toHaveCSS("color", color);
      await expect(trigger).toHaveCSS("background-color", background);
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await trigger.press("Enter");
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      const disabled = getUiFixture(page, "disabled", "true").getByRole(
        "button",
        { name: "Connection details" },
      );
      await expect(disabled).toBeDisabled();
      await expect(disabled).toHaveCSS("cursor", "not-allowed");
    });

    test("opens and selects a real Select option", async ({ page }) => {
      const fixture = await openUiFixture(
        page,
        "select",
        "defaultValue",
        "weekly",
      );
      const trigger = fixture.getByRole("combobox", {
        name: "Reporting interval",
      });
      await expect(trigger).toHaveCSS("cursor", "pointer");
      await page.mouse.move(0, 0);
      const { background, color } = await trigger.evaluate((element) => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, color: style.color };
      });
      await trigger.hover();
      await expect(trigger).not.toHaveCSS("color", color);
      await expect(trigger).toHaveCSS("background-color", background);
      await trigger.click();
      const daily = page.getByRole("option", { name: "Daily" });
      await expect(daily).toHaveCSS("cursor", "pointer");
      await daily.click();
      await expect(trigger).toContainText("Daily");
    });

    test("opens and dismisses the Dialog, Popover, Tooltip, and Drawer", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      const dialogFixture = await openUiFixture(
        page,
        "dialog",
        "defaultOpen",
        "false",
      );
      await dialogFixture.getByRole("button", { name: "Open dialog" }).click();
      await expect(page.getByRole("dialog")).toContainText("Review changes");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      const popoverFixture = await openUiFixture(
        page,
        "popover",
        "defaultOpen",
        "false",
      );
      await popoverFixture
        .getByRole("button", { name: "Open details" })
        .click();
      const popoverHeading = page.getByRole("heading", {
        name: "Quick details",
        exact: true,
      });
      await expect(popoverHeading).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popoverHeading).toHaveCount(0);

      const tooltipFixture = await openUiFixture(
        page,
        "tooltip",
        "defaultOpen",
        "false",
      );
      await tooltipFixture
        .getByRole("button", { name: "What is this?" })
        .focus();
      await expect(page.getByRole("tooltip")).toContainText(
        "short contextual hint",
      );

      const drawerFixture = await openUiFixture(
        page,
        "drawer",
        "defaultOpen",
        "false",
      );
      await drawerFixture.getByRole("button", { name: "Open drawer" }).click();
      await expect(page.getByRole("dialog")).toContainText("Session details");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    test("uses Calendar, Switch, dropdown, alert dialog, and Sheet interactions", async ({
      page,
    }) => {
      const calendar = await openUiFixture(
        page,
        "calendar",
        "defaultMonth",
        "september-2025",
      );
      await calendar.getByRole("button", { name: /next month/i }).click();
      await expect(calendar).toContainText("October 2025");

      const switchFixture = await openUiFixture(
        page,
        "switch",
        "defaultChecked",
        "true",
      );
      const notifications = switchFixture.getByRole("switch", {
        name: "Enable notifications",
      });
      await expect(notifications).toHaveAttribute("data-state", "checked");
      await notifications.click();
      await expect(notifications).toHaveAttribute("data-state", "unchecked");

      const menuFixture = await openUiFixture(
        page,
        "dropdown-menu",
        "defaultOpen",
        "false",
      );
      await menuFixture.getByRole("button", { name: "Report actions" }).click();
      await page.getByRole("menuitem", { name: "Export CSV" }).click();
      await expect(page.getByRole("menu")).toHaveCount(0);

      const alertFixture = await openUiFixture(
        page,
        "alert-dialog",
        "defaultOpen",
        "false",
      );
      await alertFixture.getByRole("button", { name: "Remove report" }).click();
      await expect(page.getByRole("alertdialog")).toContainText(
        "Remove saved report?",
      );
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);

      const sheetFixture = await openUiFixture(
        page,
        "sheet",
        "defaultOpen",
        "false",
      );
      await sheetFixture.getByRole("button", { name: "Open settings" }).click();
      await expect(page.getByRole("dialog")).toContainText("Display settings");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    test("renders production Table, Sidebar, Card, and Goal fixtures", async ({
      page,
    }) => {
      const table = await openUiFixture(
        page,
        "table",
        "children",
        "three-rows",
      );
      await expect(table).toContainText("/pricing");

      const sidebar = await openUiFixture(page, "sidebar", "side", "left");
      await expect(
        sidebar.getByRole("button", { name: "Overview" }),
      ).toHaveAttribute("data-active", "true");

      const card = await openUiFixture(page, "card", "children", "metric-card");
      await expect(card).toContainText("1,284");

      const goal = await openUiFixture(
        page,
        "goal-visualization",
        "visitors",
        "with-comparison",
      );
      await expect(goal).toContainText("+25.0%");
      const conversion = getUiFixture(
        page,
        "visitorConversion",
        "with-comparison",
      );
      await expect(conversion.getByRole("progressbar")).toHaveCount(2);
      await expect(
        getUiFixture(page, "sessions", "with-comparison"),
      ).toContainText("-8.0%");
    });

    test("renders Funnel and traffic share Product UI fixtures", async ({
      page,
    }) => {
      const funnel = await openUiFixture(page, "funnel", "state", "ready");
      await expect(funnel).toContainText("Visited a landing page");
      await expect(funnel).toContainText("Viewed pricing");
      await expect(funnel).toContainText("Started a trial");
      await expect(funnel).toContainText("converted sessions");
      await expect(funnel).toContainText("343/2,400");
      await expect(funnel).toContainText("14.3%");
      await expect(funnel).toContainText("61%");
      await expect(funnel).toContainText("27.2%");

      const funnelComparison = await openUiFixture(
        page,
        "funnel",
        "comparison",
        "ready",
      );
      await expect(funnelComparison).toContainText("Overall conversion");
      await expect(funnelComparison).toContainText("14.3%");
      await expect(funnelComparison).toContainText("+19.2%");

      const sharing = await openUiFixture(
        page,
        "sharing",
        "comparisonItems",
        "previous period",
      );
      await expect(sharing).toContainText("Traffic sources");
      await expect(sharing).toContainText("Previous period");
      const searchSegment = sharing
        .getByRole("button", {
          name: /Search/,
        })
        .first();
      await searchSegment.focus();
      await expect(searchSegment).toBeFocused();
    });

    test("renders the realtime traffic Product UI fixture", async ({
      page,
    }) => {
      const realtime = await openUiFixture(
        page,
        "realtime-traffic-trend",
        "state",
        "ready",
      );
      await expect(realtime).toContainText("Realtime traffic");
      await expect(realtime).toContainText("Visitors");
      await expect(realtime).toContainText("Views");
      await expect(realtime.locator("[data-slot='chart'] svg")).toBeVisible();
      await expectRealtimePlotReady(realtime);
    });

    test("captures representative canonical visual states", async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: 1280, height: 900 });

      const fixtures = [
        ["button", "variant", "default"],
        ["button", "variant", "outline"],
        ["button", "variant", "destructive"],
        ["table", "children", "three-rows"],
        ["goal-visualization", "visitors", "with-comparison"],
        ["goal-visualization", "visitorConversion", "with-comparison"],
        ["funnel", "comparison", "ready"],
        ["realtime-traffic-trend", "state", "ready"],
        ["sharing", "comparisonItems", "previous period"],
      ] as const;

      for (const [component, prop, value] of fixtures) {
        const fixture = await openUiFixture(page, component, prop, value);
        await page.evaluate(async () => document.fonts.ready);
        await fixture.evaluate((element) => {
          element.scrollIntoView({
            block: "center",
            inline: "nearest",
            behavior: "instant",
          });
        });
        await expect
          .poll(() =>
            fixture.evaluate((element) => {
              const rect = element.getBoundingClientRect();
              const inset = 8;
              return [
                [rect.left + inset, rect.top + inset],
                [rect.right - inset, rect.top + inset],
                [rect.left + inset, rect.bottom - inset],
                [rect.right - inset, rect.bottom - inset],
              ].every(([x, y]) =>
                element.contains(document.elementFromPoint(x, y)),
              );
            }),
          )
          .toBe(true);
        if (component === "realtime-traffic-trend") {
          await expectRealtimePlotReady(fixture);
        }
        await page.mouse.move(0, 0);
        await expect(fixture).toHaveScreenshot(
          `${component}.${prop}.${value.replaceAll(" ", "-")}.png`,
          {
            animations: "disabled",
            caret: "hide",
            maxDiffPixelRatio: 0.02,
          },
        );
      }

      const dialogFixture = await openUiFixture(
        page,
        "dialog",
        "defaultOpen",
        "false",
      );
      await dialogFixture.getByRole("button", { name: "Open dialog" }).click();
      await expect(page.getByRole("dialog")).toHaveScreenshot(
        "dialog.scenario.confirmation.open.png",
        {
          animations: "disabled",
          caret: "hide",
          maxDiffPixelRatio: 0.02,
        },
      );
    });
  });
}

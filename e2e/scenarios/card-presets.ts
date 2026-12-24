import { expect, type Page, test } from "@playwright/test";

import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const OWNER = {
  username: "card-preset-owner",
  password: "card-preset-owner-1",
};
const PATHS = ["/first", "/first", "/first", "/second"];

/** The figure a metric card shows, found by the card's title. */
const figure = (page: Page, title: string) =>
  page
    .locator('section[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) })
    .locator("[data-canvas-scalar-display]");

const saved = (page: Page, method: "PATCH" | "POST") =>
  page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      new URL(response.url()).pathname.startsWith("/api/private/dashboards"),
  );

/** Presets from the first dashboard to a card on another one, on real data. */
export function registerCardPresetScenario(context: E2eContext) {
  test("builds dashboards from presets and copies their cards", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1660, height: 1040 });
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const originalNow = clock.payload?.data?.nowMs;
    if (clock.status !== 200 || originalNow === undefined)
      throw new Error("The isolated Worker clock is unavailable");
    const setClock = (nowMs: number) =>
      context.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    // Reports cover the last days of the browser's clock, not the frozen one.
    const now = Date.now();
    const at = now - 60_000;
    try {
      expect((await setClock(now)).status).toBe(200);
      await signIn(page, "admin", context.adminPassword);
      const owner = await apiRequest<{
        id: string;
        team: { id: string; slug: string };
      }>(page, "POST", "/api/private/admin/users", {
        email: OWNER.username + "@example.test",
        name: "Card Preset Owner",
        password: OWNER.password,
        systemRole: "user",
        teamName: "Card Preset Team",
        teamSlug: "card-presets",
        username: OWNER.username,
      });
      expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
      const team = owner.payload.data!.team;
      const site = await apiRequest<{ id: string; slug: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "Preset source",
          domain: "card-presets.example.test",
          publicEnabled: false,
        },
      );
      expect(site.status, JSON.stringify(site.payload)).toBe(200);
      const siteId = site.payload.data!.id;
      const seeded = await context.e2eControlRequest(
        page,
        "POST",
        "d1/execute",
        {
          sql: [
            `INSERT OR IGNORE INTO site_identities(site_id) VALUES ('${siteId}');`,
            ...PATHS.map(
              (path, index) =>
                "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)" +
                ` SELECT site_pk,site_id,'preset-${index}','preset-${index}','preset-${index}','${path}',${at + index * 1000},${at + index * 1000},'complete','card-presets.example.test'` +
                ` FROM site_identities WHERE site_id='${siteId}';`,
            ),
          ].join("\n"),
        },
      );
      expect(seeded.status, JSON.stringify(seeded.payload)).toBe(200);

      await signIn(page, OWNER.username, OWNER.password);
      const teamPath = "/en/app/" + team.slug;

      // A whole dashboard, on the only site there is.
      await page.goto(teamPath + "/dashboards/new", {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("radio", { name: /^Website overview/u }).click();
      const create = page.getByRole("button", { name: "Create and edit" });
      await expect(create).toBeEnabled();
      const created = saved(page, "POST");
      await create.click();
      expect((await created).status()).toBe(201);
      await expect(figure(page, "Views")).toHaveText("4", {
        timeout: 20_000,
      });
      const cards = page.locator("[data-card-id]");
      const count = await cards.count();

      // One more card, chosen by what it answers.
      await page
        .getByRole("button", { name: "Add card", exact: true })
        .first()
        .click();
      const editor = page.getByRole("dialog", {
        name: "Add card",
        exact: true,
      });
      await editor
        .getByRole("button", { name: /^Start from a preset/u })
        .click();
      const gallery = page.getByRole("dialog", { name: "Card presets" });
      await gallery.getByRole("searchbox").fill("key figure");
      await gallery.locator('[data-card-preset="traffic-kpi"]').click();
      await gallery.getByRole("button", { name: "Use preset" }).click();
      await expect(gallery).toBeHidden();
      await editor
        .getByRole("button", { name: "Add card", exact: true })
        .click();
      await expect(editor).toBeHidden();
      await expect(cards).toHaveCount(count + 1);
      const updated = saved(page, "PATCH");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      expect((await updated).status()).toBe(200);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(cards).toHaveCount(count + 1);

      // Its copy reads the same on a dashboard of its own.
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await cards.last().getByRole("button", { name: "More actions" }).click();
      await page
        .getByRole("menuitem", { name: "Copy to another dashboard" })
        .click();
      const target = page.getByRole("dialog", {
        name: "Add card to dashboard",
      });
      await target
        .getByRole("radio", { name: "New personal dashboard" })
        .click();
      const copied = saved(page, "POST");
      await target.getByRole("button", { name: "Add card" }).click();
      expect((await copied).status()).toBe(201);
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await expect(page).toHaveURL(/\/en\/app\/dashboards\//u);
      await expect(cards).toHaveCount(1);
      await expect(
        cards.locator("[data-canvas-scalar-display]").first(),
      ).toHaveText("4", { timeout: 20_000 });
    } finally {
      expect((await setClock(originalNow)).status).toBe(200);
    }
  });
}

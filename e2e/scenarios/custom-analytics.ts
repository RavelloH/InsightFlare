import { expect, test } from "@playwright/test";

import type { CustomAnalysisDetail } from "../../src/lib/custom-dashboards/contract/custom-analysis";
import type { E2eContext } from "../support/flow-context";
import { createSites } from "../support/plugin-site";

export function registerCustomAnalysisScenario(context: E2eContext) {
  test("Project analysis opens from Events and persists shared Canvas cards", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const owner = "custom-analysis-owner";
    const [siteId, otherSiteId] = await createSites(context, page, owner, [
      "analysis-primary",
      "analysis-secondary",
    ]);
    const site = "/en/app/" + owner + "/" + siteId;
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(site + "/events", { waitUntil: "domcontentloaded" });
    const tab = page.getByRole("button", {
      name: "Custom Analysis",
      exact: true,
    });
    await expect(tab).toBeVisible();
    await tab.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "New analysis" }).click();

    const heading = "Launch analysis";
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(heading);
    await page.getByRole("button", { name: "Open draft", exact: true }).click();
    const query = "?siteId=" + encodeURIComponent(siteId);
    const beforeSave = await page.request.get(
      "/api/private/custom-analyses" + query,
    );
    expect((await beforeSave.json()).data.items).toHaveLength(0);
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    await expect(tab).toHaveAttribute("aria-current", "page");
    await page
      .getByRole("button", { name: "Add card", exact: true })
      .first()
      .click();
    const editor = page.getByRole("dialog", { name: "Add card", exact: true });
    await expect(editor).toBeVisible();
    await editor.getByRole("button", { name: "Add card", exact: true }).click();
    await expect(editor).toBeHidden();
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/private/custom-analyses",
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const analysis = ((await response.json()) as { data: CustomAnalysisDetail })
      .data;
    expect(analysis.config.cards).toHaveLength(1);
    const detail =
      "/api/private/custom-analyses/" + encodeURIComponent(analysis.id);
    await expect(page).toHaveURL(new RegExp("/events/analysis/" + analysis.id));
    const origin = new URL(page.url()).origin;
    const headers = { origin, "if-match": '"' + analysis.version + '"' };
    const patched = await page.request.patch(detail + query, {
      headers,
      data: { description: "Shared with the project" },
    });
    expect(patched.status()).toBe(200);
    const current = ((await patched.json()) as { data: CustomAnalysisDetail })
      .data;

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-card-id]")).toHaveCount(1);
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    const crossProject = await page.request.get(
      detail + "?siteId=" + encodeURIComponent(otherSiteId),
    );
    expect(crossProject.status()).toBe(404);

    const stale = await page.request.patch(detail + query, {
      headers,
      data: { name: "Stale" },
    });
    expect(stale.status()).toBe(409);
    const copied = await page.request.post(detail + "/copy" + query, {
      headers: { origin, "if-match": '"' + current.version + '"' },
      data: { name: "Independent copy" },
    });
    expect(copied.status()).toBe(201);
    const copy = ((await copied.json()) as { data: CustomAnalysisDetail }).data;
    expect(copy.id).not.toBe(analysis.id);
    expect(copy.config).toEqual(current.config);
    const archived = await page.request.delete(detail + query, {
      headers: { origin, "if-match": '"' + current.version + '"' },
    });
    expect(archived.status()).toBe(200);
    expect((await page.request.get(detail + query)).status()).toBe(404);
    expect(
      (
        await page.request.get(
          "/api/private/custom-analyses/" + copy.id + query,
        )
      ).status(),
    ).toBe(200);
  });
}

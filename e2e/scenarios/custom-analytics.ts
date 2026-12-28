import type { InsightFlareClient } from "@insightflare/sdk-browser/client";
import { expect, type Request, test } from "@playwright/test";

import type { CustomAnalysisDetail } from "../../src/lib/custom-dashboards/contract/custom-analysis";
import type { E2eContext } from "../support/flow-context";
import {
  createSites,
  openFixture,
  reportedEvents,
  savePlugins,
  withRealTime,
} from "../support/plugin-site";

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

  test("Project analysis generates from events and applies a business preset before saving", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    if (!baseURL) throw new Error("Missing local E2E Worker URL");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw new Error("Project analysis fixture requires a local Worker");

    await withRealTime(context, page, async (syncClock) => {
      const owner = "analysis-creation-owner";
      const slug = "analysis-creation-primary";
      const [siteId] = await createSites(context, page, owner, [slug]);
      if (!siteId) throw new Error("Missing fixture project");
      await savePlugins(page, siteId, hostname, {
        visitor: true,
        pageview: true,
      });
      const path = "/analysis-creation-fixture";
      const checkout = "analysis_checkout";
      const signup = "analysis_signup";
      const unrelated = "analysis_control";
      const source = await openFixture(browser, {
        origin,
        path,
        html:
          '<!doctype html><meta charset="utf-8"><script src="/script.js?siteId=' +
          encodeURIComponent(siteId) +
          '"></script>',
      });
      try {
        await source.tab.waitForFunction(
          () =>
            typeof Reflect.get(window, "insightflare")?.track === "function",
        );
        await source.tab.evaluate(
          ({ checkout, signup, unrelated }) => {
            const sdk = Reflect.get(
              window,
              "insightflare",
            ) as InsightFlareClient;
            sdk.track(checkout, { plan: "monthly" });
            sdk.track(checkout, { plan: "yearly" });
            sdk.track(checkout, { plan: "monthly" });
            sdk.track(signup, { plan: "free" });
            sdk.track(signup, { plan: "pro" });
            sdk.track(unrelated, { plan: "team" });
          },
          { checkout, signup, unrelated },
        );
        await expect.poll(() => source.events.length).toBe(6);
        source.expectHealthy();
      } finally {
        await source.context.close();
      }
      await expect
        .poll(() => reportedEvents(context, page, siteId))
        .toEqual({
          [checkout]: 3,
          [signup]: 2,
          [unrelated]: 1,
        });
      await syncClock();

      const site = "/en/app/" + owner + "/" + slug;
      const endpoint = "/api/private/custom-analyses";
      const search = "?siteId=" + encodeURIComponent(siteId);
      const savedNames = async () => {
        const response = await page.request.get(endpoint + search);
        expect(response.status()).toBe(200);
        const result = (await response.json()) as {
          data: { items: Array<{ name: string }> };
        };
        return result.data.items.map(({ name }) => name).sort();
      };
      const saved: string[] = [];
      const creates: Request[] = [];
      const isCreate = (request: Request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === endpoint;
      const recordCreate = (request: Request) => {
        if (isCreate(request)) creates.push(request);
      };
      page.on("request", recordCreate);
      await page.setViewportSize({ width: 1440, height: 960 });
      try {
        for (const sample of [
          {
            mode: "Generate from events",
            name: "Generated activities",
            events: [checkout, signup],
            count: 5,
          },
          {
            mode: "Business preset",
            name: "Preset checkout",
            events: [checkout],
            count: 3,
          },
        ]) {
          await test.step(sample.mode, async () => {
            await page.goto(site + "/events/analysis/new", {
              waitUntil: "domcontentloaded",
            });
            await page
              .getByRole("textbox", { name: "Name", exact: true })
              .fill(sample.name);
            await page
              .getByRole("radio", { name: sample.mode, exact: true })
              .click();
            if (sample.mode === "Business preset")
              await expect(
                page.getByRole("radio", { name: /^Event overview\b/ }),
              ).toBeChecked();
            const catalog = page.getByRole("group", {
              name: "Choose events",
              exact: true,
            });
            for (const eventName of sample.events) {
              const event = catalog.getByRole("checkbox", {
                name: eventName,
                exact: true,
              });
              await event.click();
              await expect(event).toBeChecked();
            }

            const preview = page.getByRole("region", {
              name: "Sample data",
              exact: true,
            });
            await expect(preview.locator("[inert]").first()).toBeVisible();
            const openDraft = page.getByRole("button", {
              name: "Open draft",
              exact: true,
            });
            await expect(openDraft).toBeEnabled();
            expect(creates).toHaveLength(saved.length);
            expect(await savedNames()).toEqual([...saved].sort());

            await openDraft.click();
            const title = page.getByRole("heading", {
              name: sample.name,
              exact: true,
              level: 1,
            });
            await expect(title).toBeVisible();
            const cards = page.locator("[data-card-id]");
            await expect(cards.first()).toBeVisible();
            expect(creates).toHaveLength(saved.length);
            expect(await savedNames()).toEqual([...saved].sort());

            const created = page.waitForResponse((response) =>
              isCreate(response.request()),
            );
            await page
              .getByRole("button", { name: "Save", exact: true })
              .click();
            const response = await created;
            expect(response.status()).toBe(201);
            const { data } = (await response.json()) as {
              data: CustomAnalysisDetail;
            };
            saved.push(sample.name);
            expect(data.config.cards.length).toBeGreaterThan(3);
            const activity = data.config.cards.find(
              (card) => card.title === "Event activity",
            );
            if (!activity)
              throw new Error("Missing the saved Event activity card");
            expect(activity).toMatchObject({
              visualization: { mode: "preset", presetId: "metric-list" },
              queries: [
                {
                  kind: "explore",
                  source: { type: "site", siteId },
                  definition: {
                    source: "event",
                    eventTargets: sample.events.map(
                      (eventName) => "custom:" + eventName,
                    ),
                    measures: expect.arrayContaining([
                      { id: "events", operation: "count", entity: "event" },
                    ]),
                  },
                },
              ],
            });
            await expect(page).toHaveURL(
              new RegExp("/events/analysis/" + data.id),
            );
            await page.reload({ waitUntil: "domcontentloaded" });
            await expect(title).toBeVisible();
            await expect(cards).toHaveCount(data.config.cards.length);
            const metric = page.locator('[data-card-id="' + activity.id + '"]');
            await metric.scrollIntoViewIfNeeded();
            await expect(
              metric.getByText(String(sample.count), { exact: true }).first(),
            ).toBeVisible({
              timeout: 25_000,
            });

            const detail = await page.request.get(
              endpoint + "/" + encodeURIComponent(data.id) + search,
            );
            expect(detail.status()).toBe(200);
            const persisted = (await detail.json()) as {
              data: CustomAnalysisDetail;
            };
            expect(persisted.data.config).toEqual(data.config);
            expect(await savedNames()).toEqual([...saved].sort());
            expect(creates).toHaveLength(saved.length);
          });
        }
      } finally {
        page.off("request", recordCreate);
      }
    });
  });
}

import { expect, type Page, test } from "@playwright/test";

import { buildGoalSeed } from "../../scripts/e2e/seed-goal";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const EVENT_NAME = "p2_e2e";
const EVENT_KEY = "custom:" + EVENT_NAME;
const BROWSER_PATH = "/e2e-goal-first-bucket";
const SERVER_PATH = "/e2e-goal-second-bucket";
const VISIT_ONLY_PATH = "/e2e-goal-other-visitor";

function sqlText(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function pageRow(page: Page, pathname: string) {
  return page.getByRole("row", {
    name: "View details: " + pathname,
    exact: true,
  });
}

/** Existing, independent Worker harness; no prior serial-test fixtures needed. */
export function registerP2AnalyticsScenario(context: E2eContext) {
  test("P2 isolated: advanced event filters and saved dashboard formulas", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    const oldClock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(oldClock.status).toBe(200);
    const previousNow = oldClock.payload?.data?.nowMs;
    if (previousNow === undefined) throw new Error("Missing test clock");

    const nowMs = Date.now();
    const setClock = (next: number) =>
      context.e2eControlRequest(page, "POST", "clock/set", { nowMs: next });

    try {
      expect((await setClock(nowMs)).status).toBe(200);
      await signIn(page, "admin", context.adminPassword);

      const username = "p2-browser-owner";
      const password = "p2-browser-test-password";
      const owner = await apiRequest<{ team: { id: string; slug: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: username + "@example.test",
          name: "P2 Browser Owner",
          password,
          systemRole: "user",
          teamName: "P2 Browser Team",
          teamSlug: "p2-browser-team",
          username,
        },
      );
      expect(owner.status).toBe(200);
      const team = owner.payload.data!.team;

      const createdSite = await apiRequest<{ id: string; projectSlug: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "P2 Browser Web",
          domain: "p2-browser.example.test",
          publicEnabled: false,
        },
      );
      expect(createdSite.status).toBe(200);
      const { id: siteId, projectSlug } = createdSite.payload.data!;
      expect(projectSlug).toBeTruthy();

      // Reuse the Worker harness's real three-Visit fixture. The first two
      // have linked events with the same key but different origins. The third
      // Visit has no event. An independent event has no synthetic Visit. The
      // server-linked Visit also has a different Browser key, which must not
      // satisfy both predicates by mixing two different event rows.
      const anchor = nowMs - 60 * 60 * 1000;
      // Visit IDs are global and the Goals scenario seeds the same fixture.
      const runId = context.runId + "-p2";
      const sitePk =
        "(SELECT site_pk FROM site_identities WHERE site_id = " +
        sqlText(siteId) +
        ")";
      const sql = [
        buildGoalSeed({
          eventName: EVENT_NAME,
          nowMs: anchor,
          runId,
          siteId,
        }).trimEnd(),
        "UPDATE events SET source='server' WHERE site_pk=" +
          sitePk +
          " AND event_id=" +
          sqlText(runId + "-goal-event-b") +
          ";",
        "INSERT INTO events (site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes) " +
          "SELECT " +
          sitePk +
          "," +
          sqlText(runId + "-p2-independent") +
          ",id," +
          anchor +
          "," +
          anchor +
          ",'server',1,2 FROM event_names WHERE owner_scope=" +
          sitePk +
          " AND name=" +
          sqlText(EVENT_NAME) +
          ";",
        "INSERT INTO event_names (site_pk,name) VALUES (" +
          sitePk +
          ",'p2_unrelated');",
        "INSERT INTO events (site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,node_count,payload_bytes) " +
          "SELECT " +
          sitePk +
          "," +
          sqlText(runId + "-p2-unrelated") +
          ",id," +
          anchor +
          "," +
          anchor +
          ",'browser'," +
          sqlText(runId + "-goal-visit-b") +
          ",1,2 FROM event_names WHERE owner_scope=" +
          sitePk +
          " AND name='p2_unrelated';",
      ].join("\n");
      const seeded = await context.e2eControlRequest(
        page,
        "POST",
        "d1/execute",
        { sql },
      );
      expect(seeded.status, JSON.stringify(seeded.payload)).toBe(200);

      await signIn(page, username, password);
      const teamPath = "/en/app/" + team.slug;
      await page.goto(
        teamPath + "/" + encodeURIComponent(projectSlug) + "/pages?range=30d",
        { waitUntil: "domcontentloaded" },
      );
      await page
        .getByRole("table")
        .first()
        .evaluate((table) => {
          table.scrollIntoView({ block: "start" });
        });
      await expect(pageRow(page, BROWSER_PATH)).toBeVisible();
      await expect(pageRow(page, SERVER_PATH)).toBeVisible();
      await expect(pageRow(page, VISIT_ONLY_PATH)).toBeVisible();

      await page
        .getByRole("button", { name: "Filter", exact: true })
        .first()
        .click();
      const filter = page.getByRole("dialog", { name: "Filters", exact: true });
      await expect(filter).toBeVisible();
      const chooseField = async (name: string) => {
        await filter
          .getByRole("button", { name: "Add condition", exact: true })
          .click();
        await filter
          .getByRole("button", { name: "Page path", exact: true })
          .last()
          .click();
        await page.getByRole("button", { name, exact: true }).last().click();
      };

      await chooseField("Event key");
      await filter
        .getByRole("button", { name: "(Not set)", exact: true })
        .last()
        .click();
      const eventOption = page.getByRole("button", {
        name: /^custom:p2_e2e(?:\s+\d+)?$/u,
      });
      await expect(eventOption).toBeVisible();
      await eventOption.click();

      await chooseField("Event source");
      await filter
        .getByRole("button", { name: "(Not set)", exact: true })
        .last()
        .click();
      const sourceOption = page.getByText("Browser", { exact: true }).last();
      await expect(sourceOption).toBeVisible();
      await sourceOption.click();

      const lastExpression = filter.getByRole("textbox", {
        name: "Filter expression",
        exact: true,
      });
      await expect(lastExpression).toHaveValue(
        /event\.key[\s\S]*custom:p2_e2e/u,
      );
      await expect(lastExpression).toHaveValue(/event\.source[\s\S]*browser/u);
      await filter
        .getByRole("button", { name: "Apply Filters", exact: true })
        .click();
      await expect(filter).toBeHidden();
      await expect(pageRow(page, BROWSER_PATH)).toBeVisible();
      await expect(pageRow(page, SERVER_PATH)).toHaveCount(0);
      await expect(pageRow(page, VISIT_ONLY_PATH)).toHaveCount(0);
      const filterValues = [...new URL(page.url()).searchParams.values()];
      expect(filterValues).toContain(EVENT_KEY);
      expect(filterValues).toContain("browser");

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(pageRow(page, BROWSER_PATH)).toBeVisible();
      await expect(pageRow(page, SERVER_PATH)).toHaveCount(0);
      await expect(pageRow(page, VISIT_ONLY_PATH)).toHaveCount(0);

      // Start from a pre-existing A–F format and prove both operand-specific
      // data and normal editor/save/reload work with the shared evaluator.
      const cardId = "p2-calculated-ratio";
      const formula = "(B - A) / B";
      const createdDashboard = await apiRequest<{ dashboard: { id: string } }>(
        page,
        "POST",
        "/api/private/dashboards",
        {
          teamId: team.id,
          name: "P2 Formula Compatibility",
          visibility: "private",
          config: {
            defaults: { range: { preset: "30d" } },
            cards: [
              {
                id: cardId,
                title: "P2 Share of page views",
                visualization: { type: "metric", options: { trend: "off" } },
                slots: {
                  value: {
                    type: {
                      definitionId: "calculated",
                      shape: "scalar",
                      semanticParams: {
                        formula: "A / B",
                        operands: {
                          A: {
                            definitionId: "traffic.views",
                            filterDsl: 'page.path eq "' + BROWSER_PATH + '"',
                          },
                          B: { definitionId: "traffic.views" },
                        },
                        format: { kind: "percent", decimals: 1 },
                        polarity: "neutral",
                      },
                    },
                    bindings: [
                      {
                        id: cardId + "-binding",
                        source: { type: "site", siteId },
                        context: { filterMode: "inherit" },
                      },
                    ],
                  },
                },
              },
            ],
            layout: {
              baseColumns: 6,
              items: [{ cardId, size: "bigCube" }],
            },
          },
        },
      );
      expect(
        createdDashboard.status,
        JSON.stringify(createdDashboard.payload),
      ).toBe(201);
      const dashboardId = createdDashboard.payload.dashboard!.id;
      await page.goto(
        teamPath + "/dashboards/" + encodeURIComponent(dashboardId),
        {
          waitUntil: "domcontentloaded",
        },
      );

      const card = page.locator('[data-card-id="' + cardId + '"]');
      const metric = card.locator("[data-canvas-scalar-display]");
      await expect(metric).toHaveText("33.3%", { timeout: 20_000 });
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      // In edit mode the card body is pointer-inert. The section receives
      // the real double-click, which bubbles to the existing edit listener.
      await card
        .locator('section[data-slot="card"]')
        .dblclick({ timeout: 10_000 });

      const cardEditor = page.getByRole("dialog", {
        name: "Edit card",
        exact: true,
      });
      const formulaInput = cardEditor.getByLabel("Formula", { exact: true });
      await expect(formulaInput).toHaveValue("A / B");
      await formulaInput.fill(formula);
      // The formula step applies itself before the card does.
      await cardEditor
        .getByRole("region", { name: "Calculation", exact: true })
        .getByRole("button", { name: "Done", exact: true })
        .click();
      await cardEditor
        .getByRole("button", { name: "Done", exact: true })
        .last()
        .click();
      await expect(cardEditor).toBeHidden();

      const save = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname ===
            "/api/private/dashboards/" + encodeURIComponent(dashboardId),
      );
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const saved = await save;
      expect(saved.status()).toBe(200);
      expect(saved.request().postDataJSON()).toMatchObject({
        config: {
          cards: [
            {
              id: cardId,
              transforms: expect.arrayContaining([
                expect.objectContaining({
                  kind: "formula",
                  params: expect.objectContaining({
                    outputs: [expect.objectContaining({ expression: formula })],
                  }),
                }),
              ]),
            },
          ],
        },
      });
      await expect(metric).toHaveText("66.7%", { timeout: 20_000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(metric).toHaveText("66.7%", { timeout: 20_000 });
    } finally {
      expect((await setClock(previousNow)).status).toBe(200);
    }
  });
}

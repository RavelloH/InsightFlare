import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

import { buildGoalSeed } from "../../scripts/e2e/seed-goal";
import { apiRequest, apiV1Request } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext, Member, Team, User } from "../support/flow-context";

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

/** The card editor's blocks grow and fade as they change. A menu opened before
 * they come to rest is carried out of reach with the field it belongs to. */
async function editorSettled(dialog: Locator) {
  await dialog.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let last = "";
        let since = performance.now();
        const check = () => {
          const next = Array.from(
            element.querySelectorAll("[data-editor-section]"),
          )
            .map((section) => {
              const { top, height } = section.getBoundingClientRect();
              return `${top}:${height}`;
            })
            .join();
          const now = performance.now();
          if (next !== last) {
            last = next;
            since = now;
          }
          if (now - since >= 300) resolve();
          else requestAnimationFrame(check);
        };
        check();
      }),
  );
}

/** Ordinary V2 UI + real authenticated D1 fixed-count provider. The seed has
 * nine in-window facts across the granted sites; extra, outside and denied
 * facts must not be counted. No Demo data, intercepted responses or draft SQL. */
async function verifyPortableExactCast(
  page: Page,
  detailPath: string,
  cardId: string,
) {
  const detail = detailPath + "?configVersion=2";
  const card = page.locator('[data-card-id="' + cardId + '"]');
  const boardMetric = card.locator("[data-canvas-scalar-display]");
  const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
  const steps = dialog.locator('[data-editor-section="pipeline"]');
  const mapping = dialog.locator('[data-editor-section="mapping"]');
  const choose = async (label: string, option: string | RegExp) => {
    await editorSettled(dialog);
    await steps.getByRole("combobox", { name: label, exact: true }).click();
    await page
      .getByRole("option", { name: option, exact: typeof option === "string" })
      .click();
  };
  const open = async () => {
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await card.locator('section[data-slot="card"]').dblclick();
    await expect(
      dialog.locator("[data-card-editor-preview] [data-canvas-scalar-display]"),
    ).toHaveText("9");
  };
  const add = async (field: string | RegExp, mode: string, as: string) => {
    await steps
      .getByRole("button", { name: "Add calculation", exact: true })
      .click();
    await choose("Calculation", "Convert field type");
    await choose("Field", field);
    await choose("Conversion", mode);
    await steps
      .getByRole("textbox", { name: "Result field name", exact: true })
      .fill(as);
    await steps.getByRole("button", { name: "Add", exact: true }).click();
  };
  type Node = {
    id: string;
    kind: string;
    inputs: string[];
    params: Record<string, string>;
  };
  type Board = {
    revision: number;
    config: {
      cards: {
        id: string;
        transforms: Node[];
        visualization: { bindings: unknown };
      }[];
    };
  };
  const read = () => apiRequest<{ dashboard: Board }>(page, "GET", detail);
  const before = (await read()).payload.dashboard;
  if (!before) throw Error("Missing signed-in fixed dashboard");
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === detailPath
    )
      writes.push(request.method());
  });
  await open();
  await steps
    .getByRole("button", { name: "Advanced options", exact: true })
    .click();
  await add(/^(?:value|.+\(value\))$/i, "Integer to text", "canonical_views");
  const authored = steps.getByText(/Step 1.*Convert field type/);
  await expect(authored).toBeVisible();
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(authored).toHaveCount(0);
  await dialog.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(authored).toBeVisible();
  // A string measure cannot bind to a numeric display; explicitly convert it
  // back, then bind the new column rather than continuing to render raw "value".
  await add("canonical_views", "Text to integer", "roundtrip_views");
  await mapping.getByRole("combobox", { name: "Value", exact: true }).click();
  await page.getByRole("option", { name: /roundtrip_views$/ }).click();
  await expect(
    dialog.locator("[data-card-editor-preview] [data-canvas-scalar-display]"),
  ).toHaveText("9");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await read()).payload.dashboard).toEqual(before);
  expect(writes).toEqual([]);
  const patch = page.waitForResponse(
    (res) =>
      res.request().method() === "PATCH" &&
      new URL(res.url()).pathname === detailPath,
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await patch).status()).toBe(200);
  const stored = (await read()).payload.dashboard;
  const saved = stored?.config.cards.find((c) => c.id === cardId);
  expect(stored?.revision).toBe(before.revision + 1);
  expect(saved?.transforms).toHaveLength(2);
  const [out, back] = saved!.transforms;
  expect(out).toMatchObject({
    kind: "cast",
    inputs: ["visit-count"],
    params: {
      fieldId: "value",
      as: "canonical_views",
      mode: "integer-to-text",
    },
  });
  expect(back).toMatchObject({
    kind: "cast",
    inputs: [out!.id],
    params: {
      fieldId: "canonical_views",
      as: "roundtrip_views",
      mode: "text-to-integer",
    },
  });
  expect(saved!.visualization.bindings).toMatchObject({
    value: [{ datasetId: back!.id, fieldId: "roundtrip_views" }],
  });
  const result = await apiRequest<{
    data: { status: string; datasets: { id: string }[] };
  }>(page, "GET", detail + "&view=data&cardId=" + cardId);
  expect(result.status).toBe(200);
  expect(result.payload.data?.status).toBe("ok");
  expect(
    result.payload.data?.datasets.find((dataset) => dataset.id === back!.id),
  ).toMatchObject({
    columns: expect.arrayContaining([
      expect.objectContaining({ id: "canonical_views", type: "string" }),
      expect.objectContaining({
        id: "roundtrip_views",
        type: "integer",
        additivity: "non-additive",
      }),
    ]),
    rows: [
      {
        values: {
          canonical_views: { kind: "value", value: "9" },
          roundtrip_views: { kind: "value", value: 9 },
        },
      },
    ],
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(boardMetric).toHaveText("9");
  await open();
  await expect(steps.getByText(/Step 2.*Convert field type/)).toBeVisible();
  await expect(
    mapping.getByRole("combobox", { name: "Value", exact: true }),
  ).toContainText("roundtrip_views");
  expect((await read()).payload.dashboard).toEqual(stored);
  expect(writes).toEqual(["PATCH"]);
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
      await cardEditor
        .getByRole("button", { name: "Done", exact: true })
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

  test("DAG A6 stored V1 survives a real Canvas edit and lossless reload", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    // Edit at the base layout width while checking the saved 4-column override.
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
    const now = Date.now();
    try {
      expect((await setClock(now)).status).toBe(200);
      await signIn(page, "admin", context.adminPassword);
      const username = "dag-v1-migration-owner";
      const password = "dag-v1-migration-password";
      const created = await apiRequest<{
        id: string;
        team: { id: string; slug: string };
      }>(page, "POST", "/api/private/admin/users", {
        email: username + "@example.test",
        name: "V1 Migration Owner",
        password,
        systemRole: "user",
        teamName: "V1 Migration Team",
        teamSlug: "dag-v1-migration",
        username,
      });
      expect(created.status, JSON.stringify(created.payload)).toBe(200);
      const owner = created.payload.data;
      if (!owner?.id || !owner.team) throw new Error("No isolated V1 owner");
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: owner.team.id,
          name: "Historical source",
          domain: "dag-v1-migration.example.test",
          publicEnabled: false,
        },
      );
      expect(site.status, JSON.stringify(site.payload)).toBe(200);
      const siteId = site.payload.data?.id;
      if (!siteId) throw new Error("No D1 V1 site");

      const dashboardId = "4096b013-2a7b-4fb1-9aaa-7ab6168a0001";
      const viewsId = "historical-views";
      const ratioId = "historical-ratio";
      const layout = {
        baseColumns: 6,
        items: [
          { cardId: viewsId, size: "fat" },
          { cardId: ratioId, size: "cube" },
        ],
        overrides: {
          "4": { order: [ratioId, viewsId], sizes: { [ratioId]: "fat" } },
        },
      };
      const defaults = {
        range: { preset: "30d" },
        filterDsl: 'page.path eq "/unmatched-dashboard-default"',
        scopePreference: "auto",
        comparison: { mode: "off" },
      };
      const legacy = {
        defaults,
        cards: [
          {
            id: viewsId,
            title: "Historical views",
            description: "Original commentary",
            visualization: { type: "metric", options: { trend: "off" } },
            slots: {
              value: {
                type: {
                  definitionId: "traffic.views",
                  shape: "scalar",
                  semanticParams: {},
                },
                bindings: [
                  {
                    id: "historical-views-binding",
                    label: "Older visits",
                    source: { type: "site", siteId },
                    context: {
                      filterMode: "independent",
                      filterDsl: "",
                      scopePreference: "auto",
                    },
                  },
                ],
              },
            },
          },
          {
            id: ratioId,
            title: "Historical share",
            description: "Kept note \u00b7 formula",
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
                        filterDsl: 'page.path eq "/historical-selected"',
                      },
                      B: { definitionId: "traffic.views" },
                    },
                    format: { kind: "percent", decimals: 1 },
                    polarity: "neutral",
                  },
                },
                bindings: [
                  {
                    id: "historical-ratio-binding",
                    label: "Older share",
                    source: { type: "site", siteId },
                    context: {
                      filterMode: "independent",
                      filterDsl: "",
                      scopePreference: "auto",
                      range: { preset: "7d" },
                    },
                  },
                ],
              },
            },
          },
        ],
        layout,
      };
      // Keep meaningful historical whitespace and Multibyte UTF-8. Inserting a V1
      // request through the app would normalize it before reaching storage.
      const legacyBytes = Buffer.from(
        JSON.stringify(legacy, null, 2) + "\n",
        "utf8",
      )
        .toString("hex")
        .toUpperCase();
      const anchor = now - 3600000;
      const insertVisit = (id: string, path: string, timestamp: number) =>
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id," +
        [
          sqlText(id),
          sqlText(id),
          sqlText(id),
          sqlText(path),
          timestamp,
          timestamp,
          "'complete'",
          "'dag-v1-migration.example.test'",
        ].join(",") +
        " FROM site_identities WHERE site_id=" +
        sqlText(siteId) +
        ";";
      const seeded = await context.e2eControlRequest(
        page,
        "POST",
        "d1/execute",
        {
          sql: [
            "INSERT OR IGNORE INTO site_identities(site_id) VALUES (" +
              sqlText(siteId) +
              ");",
            "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES (" +
              [
                sqlText(dashboardId),
                sqlText(owner.id),
                sqlText(owner.team.id),
                "'private'",
                "'Untouched dashboard name'",
                "CAST(X'" + legacyBytes + "' AS TEXT)",
                1,
                1,
              ].join(",") +
              ");",
            insertVisit("legacy-1", "/historical-selected", anchor),
            insertVisit("legacy-2", "/historical-other", anchor + 1000),
            insertVisit("legacy-3", "/historical-other", anchor + 2000),
            insertVisit(
              "legacy-outside",
              "/historical-selected",
              anchor - 40 * 86400000,
            ),
          ].join("\n"),
        },
      );
      expect(seeded.status, JSON.stringify(seeded.payload)).toBe(200);

      // Read only the test harness's own D1 file, alongside the running Worker.
      // Neither browser APIs nor a normalized GET can prove raw stored bytes.
      const isolatedState = resolve(".tmp", "e2e", context.runId, "state");
      const configuredState = process.env.INSIGHTFLARE_E2E_PERSISTENCE_PATH;
      if (!configuredState || resolve(configuredState) !== isolatedState)
        throw new Error("Expected the isolated E2E persistence directory");
      const d1 = join(isolatedState, "v3", "d1", "miniflare-D1DatabaseObject");
      const candidates = readdirSync(d1).filter((file) =>
        /^[0-9a-f]{64}\.sqlite$/.test(file),
      );
      expect(candidates).toHaveLength(1);
      const readStored = () => {
        const db = new DatabaseSync(join(d1, candidates[0]!), {
          readOnly: true,
        });
        try {
          const row = db
            .prepare(
              "SELECT name,config_version,revision,config_json,hex(CAST(config_json AS BLOB)) AS bytes FROM dashboards WHERE id=?",
            )
            .get(dashboardId);
          if (!row || typeof row.config_json !== "string")
            throw new Error("Missing stored V1 fixture");
          return { ...row, json: row.config_json };
        } finally {
          db.close();
        }
      };
      const originalRow = readStored();
      expect(originalRow).toMatchObject({
        bytes: legacyBytes,
        config_version: 1,
        revision: 1,
        name: "Untouched dashboard name",
      });

      await signIn(page, username, password);
      const detailPath = "/api/private/dashboards/" + dashboardId;
      type Dashboard = {
        revision: number;
        configVersion: number;
        storedConfigVersion: number;
        config: {
          version: number;
          cards: { id: string; title: string }[];
          layout: unknown;
          defaults: unknown;
        };
      };
      const detail = () =>
        apiRequest<{ dashboard: Dashboard }>(
          page,
          "GET",
          detailPath + "?configVersion=2",
        );
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "PATCH" &&
          new URL(request.url()).pathname === detailPath
        )
          writes.push(request.method());
      });
      await page.goto(
        "/en/app/" + owner.team.slug + "/dashboards/" + dashboardId,
        {
          waitUntil: "domcontentloaded",
        },
      );
      const before = await detail();
      expect(before.status).toBe(200);
      const baseline = before.payload.dashboard;
      if (!baseline) throw new Error("Expected normalized V1 dashboard detail");
      expect(baseline).toMatchObject({
        configVersion: 2,
        storedConfigVersion: 1,
        revision: 1,
        config: {
          version: 2,
          defaults,
          layout,
          cards: [
            {
              id: viewsId,
              title: legacy.cards[0]!.title,
              description: legacy.cards[0]!.description,
            },
            {
              id: ratioId,
              title: legacy.cards[1]!.title,
              description: legacy.cards[1]!.description,
              visualization: {
                mode: "preset",
                presetId: "metric",
                options: { trend: "off" },
              },
              transforms: [expect.objectContaining({ kind: "formula" })],
            },
          ],
        },
      });
      const views = page.locator('[data-card-id="' + viewsId + '"]');
      const ratio = page.locator('[data-card-id="' + ratioId + '"]');
      const values = async () => {
        await expect(views.locator("[data-canvas-scalar-display]")).toHaveText(
          "3",
        );
        await expect(ratio.locator("[data-canvas-scalar-display]")).toHaveText(
          "33.3%",
        );
      };
      await values();
      expect(readStored()).toEqual(originalRow);

      await page
        .getByRole("button", { name: "Edit", exact: true })
        .click({ timeout: 10_000 });
      const preview = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            response.request().method() === "POST" &&
            url.pathname === detailPath &&
            url.searchParams.get("view") === "data" &&
            url.searchParams.get("cardId") === viewsId
          );
        },
        { timeout: 15_000 },
      );
      await views
        .locator('section[data-slot="card"]')
        .dblclick({ timeout: 10_000 });
      const cardEditor = page.getByRole("dialog", {
        name: "Edit card",
        exact: true,
      });
      expect((await preview).status()).toBe(200);
      await expect(
        cardEditor.locator(
          "[data-card-editor-preview] [data-canvas-scalar-display]",
        ),
      ).toHaveText("3");
      const title = cardEditor.getByRole("textbox", {
        name: "Title",
        exact: true,
      });
      await expect(title).toHaveValue("Historical views");
      const editedTitle = "Historical views, renamed";
      await title.fill(editedTitle);
      await cardEditor
        .getByRole("button", { name: "Done", exact: true })
        .click({ timeout: 10_000 });
      await expect(cardEditor).toBeHidden();
      await expect(
        views.getByRole("heading", { name: editedTitle, exact: true }),
      ).toBeVisible();
      expect(writes).toEqual([]);
      expect(readStored()).toEqual(originalRow);
      expect((await detail()).payload.dashboard).toEqual(baseline);

      const expectedConfig = {
        ...baseline.config,
        cards: baseline.config.cards.map((card) =>
          card.id === viewsId ? { ...card, title: editedTitle } : card,
        ),
      };
      const commit = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === detailPath,
        { timeout: 15_000 },
      );
      await page
        .getByRole("button", { name: "Save", exact: true })
        .click({ timeout: 10_000 });
      const saved = await commit;
      expect(saved.status()).toBe(200);
      expect(saved.request().postDataJSON()).toEqual({
        expectedRevision: 1,
        config: expectedConfig,
      });
      expect(writes).toEqual(["PATCH"]);
      const after = await detail();
      expect(after.status).toBe(200);
      expect(after.payload.dashboard).toMatchObject({
        configVersion: 2,
        storedConfigVersion: 2,
        revision: 2,
        config: expectedConfig,
      });
      const finalRow = readStored();
      expect(finalRow).toMatchObject({
        config_version: 2,
        revision: 2,
        name: "Untouched dashboard name",
      });
      expect(JSON.parse(finalRow.json)).toEqual(expectedConfig);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        views.getByRole("heading", { name: editedTitle, exact: true }),
      ).toBeVisible();
      await expect(
        ratio.getByRole("heading", { name: "Historical share", exact: true }),
      ).toBeVisible();
      await values();
      expect((await detail()).payload.dashboard).toEqual(
        after.payload.dashboard,
      );
      expect(readStored()).toEqual(finalRow);
      expect(writes).toEqual(["PATCH"]);
    } finally {
      expect((await setClock(originalNow)).status).toBe(200);
    }
  });

  test("DAG A1 fixed Views: nine saved private sites in one logical read", async ({
    baseURL,
    browser,
    page,
  }) => {
    await savedCanvasScenario({ baseURL, browser, page }, "fixed-views");
  });

  test("DAG A5 portable exact Cast is authored, undone, saved and read back from D1", async ({
    baseURL,
    browser,
    page,
  }) => {
    await savedCanvasScenario({ baseURL, browser, page }, "portable-cast");
  });

  test("DAG A1 scoped REST and raw MCP share exact local Worker results", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("The scoped protocol fixture needs a local Worker.");

    const username = "dag-scope-protocol-owner";
    const password = "dag-local-protocol-fixture-only";
    const slug = "dag-scope-protocol-team";
    await signIn(page, "admin", context.adminPassword);
    const newOwner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: username,
        password,
        systemRole: "user",
        teamName: slug,
        teamSlug: slug,
      },
    );
    expect(newOwner.status).toBe(200);
    const team = newOwner.payload.data!.team;
    const createSite = async (label: string) => {
      const created = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "Scoped fixture " + label,
          domain: "dag-scoped-" + label + ".example.test",
          publicEnabled: false,
        },
      );
      expect(created.status).toBe(200);
      return created.payload.data!.id;
    };
    const a = await createSite("a");
    const b = await createSite("b");
    const c = await createSite("excluded");

    const fold = Date.parse("2026-11-01T05:00:00Z");
    const hour = 3_600_000;
    const to = fold + 4 * hour;
    const sitePk = (id: string) =>
      "(SELECT site_pk FROM site_identities WHERE site_id=" + sqlText(id) + ")";
    const visit = (
      site: string,
      id: string,
      timestamp: number,
      session: string,
      visitor: string,
    ) =>
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (" +
      [
        sitePk(site),
        sqlText(site),
        sqlText(id),
        sqlText(session),
        sqlText(visitor),
        "'/dag-protocol-fixture'",
        timestamp,
        timestamp,
        "'complete'",
        "'fixture.example.test'",
      ].join(",") +
      ");";
    const event = (
      site: string,
      id: string,
      timestamp: number,
      source: "browser" | "server" | "internal",
      system = false,
      linked?: string,
    ) => {
      const properties = system
        ? JSON.stringify({ orderId: id, amountMinor: 125, currency: "USD" })
        : "{}";
      const target = system
        ? -1
        : "(SELECT id FROM event_names WHERE owner_scope=" +
          sitePk(site) +
          " AND name='@purchase')";
      return (
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes) VALUES (" +
        [
          sitePk(site),
          sqlText(id),
          target,
          timestamp,
          timestamp,
          sqlText(source),
          linked ? sqlText(linked) : "NULL",
          sqlText(properties),
          system ? 4 : 1,
          Buffer.byteLength(properties),
        ].join(",") +
        ");"
      );
    };
    const linked = "dag-protocol-linked-before-window";
    const seeded = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [a, b, c].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        "INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-1,NULL,'@purchase');",
        "INSERT INTO event_names(site_pk,name) VALUES " +
          [a, b, c].map((id) => "(" + sitePk(id) + ",'@purchase')").join(",") +
          ";",
        visit(a, linked, fold - 1, "before", "before"),
        visit(a, "dag-protocol-a-first", fold, "same", "same"),
        visit(a, "dag-protocol-a-second", fold + hour + 1, "same", "same"),
        visit(
          a,
          "dag-protocol-a-after-gap",
          fold + 3 * hour,
          "a-second",
          "a-second",
        ),
        visit(b, "dag-protocol-b-second", fold + hour, "same", "same"),
        visit(b, "dag-protocol-b-after-gap", to - 1, "same", "b-second"),
        visit(
          c,
          "dag-protocol-forbidden-gap",
          fold + 2 * hour,
          "private",
          "private",
        ),
        visit(a, "dag-protocol-end-exclusive", to, "excluded", "excluded"),
        event(a, "same-event-id", fold, "browser", false, linked),
        event(a, "dag-ordinary-a", fold + 2, "server"),
        event(b, "same-event-id", fold + hour, "server"),
        event(b, "dag-ordinary-b", fold + 3 * hour, "internal"),
        event(c, "dag-forbidden-ordinary", fold + 2 * hour, "server"),
        event(a, "dag-exclusive-ordinary", to, "server"),
        event(a, "dag-system-a", fold + 5, "internal", true),
        event(b, "dag-system-b-first", fold + 6, "server", true),
        event(b, "dag-system-b-second", fold + hour + 3, "internal", true),
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour) VALUES (" +
          sitePk(a) +
          "," +
          fold / hour +
          ") ON CONFLICT(site_pk) DO UPDATE SET aggregated_until_hour=excluded.aggregated_until_hour;",
        "INSERT INTO event_hourly_rollups(site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms) SELECT " +
          sitePk(a) +
          ",id," +
          fold / hour +
          ",41,1," +
          (fold + hour) +
          " FROM event_names WHERE owner_scope=" +
          sitePk(a) +
          " AND name='@purchase';",
      ].join("\n"),
    });
    expect(seeded.status).toBe(200);

    // The key is created through the product's ordinary fixture admin UI API.
    // Requests below intentionally omit cookies; only analytics:read for A/B.
    await signIn(page, username, password);
    const issued = await apiRequest<{
      key: { scopes: string[]; siteIds: string[] };
      secret: string;
    }>(page, "POST", "/api/private/admin/api-keys", {
      teamId: team.id,
      name: "DAG scoped read fixture",
      expiresInDays: 30,
      scopes: ["analytics:read"],
      siteIds: [a, b],
    });
    expect(issued.status).toBe(200);
    const issuedKey = issued.payload.data!;
    expect(issuedKey.key.scopes).toEqual(["analytics:read"]);
    expect([...issuedKey.key.siteIds].sort()).toEqual([a, b].sort());
    const key = issuedKey.secret;
    if (!key || !key.startsWith("ifk_live_"))
      throw new Error("Missing fixture key");

    const endpoint = "/api/v1/team/analytics/explore";
    const rest = (body: Record<string, unknown>) =>
      apiV1Request<unknown>(page, "POST", endpoint, key, body);
    const protocol = async (name: string, args: Record<string, unknown>) => {
      const reply = await page.evaluate(
        async ({ name, args, token }) => {
          const response = await fetch("/mcp", {
            method: "POST",
            credentials: "omit",
            headers: {
              authorization: "Bearer " + token,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 17,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          });
          return { status: response.status, text: await response.text() };
        },
        { name, args, token: key },
      );
      expect(reply.status).toBe(200);
      const record = reply.text.trimStart().startsWith("{")
        ? reply.text
        : reply.text
            .split(/\r?\n/)
            .find((line) => line.startsWith("data: "))
            ?.slice(6);
      if (!record) throw new Error("Missing JSON-RPC result");
      return JSON.parse(record) as {
        id: number;
        error?: unknown;
        result?: {
          isError?: boolean;
          structuredContent?: unknown;
          content?: { text?: string }[];
        };
      };
    };
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const reply = await protocol(name, args);
      expect(reply.id).toBe(17);
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).not.toBe(true);
      expect(reply.result?.structuredContent).toBeDefined();
      return reply.result!.structuredContent;
    };
    const subject = { type: "sites", siteIds: [b, a] };
    const timeRange = {
      kind: "absolute",
      from: new Date(fold).toISOString(),
      to: new Date(to).toISOString(),
      timeZone: "America/New_York",
    };
    const { kind: _kind, ...effectiveRange } = timeRange;
    const discover = await rest({ mode: "discover", subject });
    expect(discover.status).toBe(200);
    const available = [
      "visit.views",
      "visit.sessions",
      "visit.site_local_visitors",
      "event.count",
      "visit.views_by_site",
      "visit.views_by_hour",
      "event.count_by_hour",
      "event.count_by_site",
      "session.observed_views_histogram",
      "visitor.observed_sessions_histogram",
      "visitor.page_event_conversion",
    ];
    expect(discover.payload.data).toMatchObject({
      mode: "discover",
      subjectType: "sites",
      capabilities: available.map((id) => ({ id })),
    });
    expect(
      await mcp("discover", { type: "capability", scopedExplore: { subject } }),
    ).toMatchObject({
      items: available.map((id) => ({ id })),
    });
    const check = async (
      query: Record<string, unknown>,
      expected: Record<string, unknown>,
      selected: { type: string; siteIds?: readonly string[] } = subject,
    ) => {
      for (const mode of ["validate", "explain", "execute"] as const) {
        const request = {
          mode,
          subject: selected,
          query: { ...query, timeRange },
        };
        const answer = await rest(request);
        expect(answer.status).toBe(200);
        expect(answer.payload.data).toMatchObject({
          mode,
          subjectType: selected.type,
          timeRange: effectiveRange,
          capability: {
            id: query.capability,
            provenance: "raw",
            precision: "exact",
            comparison: false,
          },
        });
        expect(answer.payload.data).toMatchObject(
          mode === "validate"
            ? { valid: true }
            : mode === "explain"
              ? { plannedFactStatements: 2, checksFactVolumeAtExecution: true }
              : expected,
        );
        expect(await mcp("query_scoped_explore", { request })).toEqual({
          data: answer.payload.data,
        });
      }
    };
    await check({ capability: "visit.views" }, { value: 5 });
    await check({ capability: "visit.sessions" }, { value: 3 });
    await check(
      { capability: "visit.site_local_visitors" },
      {
        value: 4,
        capability: {
          id: "visit.site_local_visitors",
          additiveAcrossTime: false,
        },
      },
      { type: "team" },
    );
    await check(
      { capability: "visit.views_by_site" },
      {
        rows: [
          { siteId: a, views: 3 },
          { siteId: b, views: 2 },
        ],
      },
    );
    await check(
      { capability: "event.count", eventKey: "custom:@purchase" },
      {
        eventKey: "custom:@purchase",
        value: 4,
      },
    );
    await check(
      { capability: "event.count", eventKey: "system:@purchase" },
      {
        eventKey: "system:@purchase",
        value: 3,
      },
    );
    await check(
      { capability: "event.count_by_site", eventKey: "custom:@purchase" },
      {
        eventKey: "custom:@purchase",
        rows: [a, b].sort().map((siteId) => ({ siteId, events: 2 })),
      },
    );
    await check(
      { capability: "event.count_by_site", eventKey: "system:@purchase" },
      {
        eventKey: "system:@purchase",
        rows: [
          { siteId: b, events: 2 },
          { siteId: a, events: 1 },
        ],
      },
    );
    await check(
      { capability: "visit.views_by_hour" },
      {
        possibleBuckets: 4,
        rows: [
          {
            bucketStart: "2026-11-01T05:00:00.000Z",
            bucketEndExclusive: "2026-11-01T06:00:00.000Z",
            utcOffsetSeconds: -14400,
            views: 1,
          },
          {
            bucketStart: "2026-11-01T06:00:00.000Z",
            bucketEndExclusive: "2026-11-01T07:00:00.000Z",
            utcOffsetSeconds: -18000,
            views: 2,
          },
          {
            bucketStart: "2026-11-01T08:00:00.000Z",
            bucketEndExclusive: "2026-11-01T09:00:00.000Z",
            utcOffsetSeconds: -18000,
            views: 2,
          },
        ],
      },
    );

    const denied = {
      mode: "execute",
      subject: { type: "sites", siteIds: [a, c] },
      query: {
        capability: "event.count_by_site",
        eventKey: "custom:@purchase",
        timeRange,
      },
    };
    const deniedRest = await rest(denied);
    expect(deniedRest.status).toBe(404);
    expect(deniedRest.payload).toMatchObject({
      error: { code: "resource_not_found" },
    });
    const deniedMcp = await protocol("query_scoped_explore", {
      request: denied,
    });
    expect(deniedMcp.result?.isError).toBe(true);
    expect(
      JSON.parse(deniedMcp.result?.content?.[0]?.text ?? "{}"),
    ).toMatchObject({ code: "unavailable" });
    // The structured copy repeats the error and nothing else.
    expect(deniedMcp.result?.structuredContent).toEqual(
      JSON.parse(deniedMcp.result?.content?.[0]?.text ?? "{}"),
    );
    expect(JSON.stringify([deniedRest.payload, deniedMcp])).not.toContain(c);

    // The already-shipped one-site path still honors its all-Event rollup.
    const old = await apiV1Request<unknown>(
      page,
      "POST",
      "/api/v1/sites/" + encodeURIComponent(a) + "/analytics/explore",
      key,
      {
        source: "event",
        grain: "event",
        dimensions: [],
        measures: [{ id: "n", operation: "count", entity: "event" }],
        timeRange: { ...timeRange, to: new Date(fold + hour).toISOString() },
      },
    );
    expect(old.status).toBe(200);
    expect(old.payload).toMatchObject({
      data: { rows: [{ measures: { n: 41 } }] },
      meta: { source: "rollup" },
    });
    // Large site, statement and fact limits remain independently covered by
    // the real SQLite protocol tests, not expensive duplicated browser data.
  });

  test("DAG A2 scoped Session and Visitor histograms share observed facts", async ({
    baseURL,
    page,
  }) => {
    await scopedHistogramScenario({ baseURL, page }, false);
  });

  test("DAG A2 Page-qualified histogram through scoped REST and MCP", async ({
    baseURL,
    page,
  }) => {
    await scopedHistogramScenario({ baseURL, page }, true);
  });

  async function scopedHistogramScenario(
    { baseURL, page }: { baseURL: string | undefined; page: Page },
    qualified: boolean,
  ) {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This histogram fixture needs a local Worker.");

    const slug = qualified ? "dag-page-qualified-facts" : "dag-observed-facts";
    const username = slug + "-owner";
    const password = slug + "-local-only";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: username,
        password,
        systemRole: "user",
        teamName: "DAG observed facts",
        teamSlug: slug,
      },
    );
    expect(owner.status).toBe(200);
    const teamId = owner.payload.data!.team.id;
    const makeSite = async (label: string) => {
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId,
          name: "Observed facts " + label,
          domain:
            (qualified ? "dag-qualified-" : "dag-observed-") +
            label +
            ".example.test",
          publicEnabled: false,
        },
      );
      expect(site.status).toBe(200);
      return site.payload.data!.id;
    };
    const a = await makeSite("a");
    const b = await makeSite("b");
    const c = await makeSite("excluded");
    const start = Date.parse("2026-12-16T10:00:00Z");
    const end = start + 3_600_000;
    const sameVisitor = "dag-private-fixture-visitor";
    const sameSession = "dag-private-fixture-session";
    const observations = [
      [a, "a-one", start, sameSession, sameVisitor],
      [a, "a-two", start + 10, sameSession, sameVisitor],
      [
        a,
        "a-other",
        start + 11,
        "dag-private-fixture-session-two",
        sameVisitor,
      ],
      [
        a,
        "a-no-session",
        start + 12,
        " \t\u00a0",
        "dag-private-fixture-other-visitor",
      ],
      [b, "b-one", start, sameSession, sameVisitor],
      [b, "b-two", start + 9, sameSession, sameVisitor],
      [b, "b-three", start + 10, sameSession, sameVisitor],
      [
        b,
        "b-other",
        start + 11,
        "dag-private-fixture-session-three",
        sameVisitor,
      ],
      [b, "b-last", end - 1, "dag-private-fixture-session-four", sameVisitor],
      [a, "exclusive", end, sameSession, sameVisitor],
      [a, "before", start - 1, "dag-private-fixture-before", sameVisitor],
      [c, "denied", start, sameSession, sameVisitor],
    ] as const;
    const qualifiedPath = "/dag-private-qualified-path";
    const matching = new Set<string>([
      "a-one",
      "a-two",
      "a-no-session",
      "b-one",
      "exclusive",
      "before",
      "denied",
    ]);
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [a, b, c].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        ...observations.map(
          ([site, visit, timestamp, session, visitor]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (" +
            [
              "(SELECT site_pk FROM site_identities WHERE site_id=" +
                sqlText(site) +
                ")",
              sqlText(site),
              // Both variants of this scenario can share one database.
              sqlText(
                "dag-private-fixture-" + (qualified ? "page-" : "") + visit,
              ),
              sqlText(session),
              sqlText(visitor),
              sqlText(
                !qualified
                  ? "/dag-observed-fixture"
                  : matching.has(visit)
                    ? qualifiedPath
                    : qualifiedPath.toUpperCase(),
              ),
              timestamp,
              timestamp,
              "'complete'",
              "'fixture.example.test'",
            ].join(",") +
            ");",
        ),
      ].join("\n"),
    });
    expect(seed.status).toBe(200);

    await signIn(page, username, password);
    const issued = await apiRequest<{
      key: { scopes: string[]; siteIds: string[] };
      secret: string;
    }>(page, "POST", "/api/private/admin/api-keys", {
      teamId,
      name: "Local histogram read fixture",
      expiresInDays: 30,
      scopes: ["analytics:read"],
      siteIds: [a, b],
    });
    expect(issued.status).toBe(200);
    const token = issued.payload.data!.secret;
    expect(issued.payload.data!.key.scopes).toEqual(["analytics:read"]);
    expect([...issued.payload.data!.key.siteIds].sort()).toEqual([a, b].sort());
    const rest = (request: Record<string, unknown>) =>
      apiV1Request<unknown>(
        page,
        "POST",
        "/api/v1/team/analytics/explore",
        token,
        request,
      );
    const protocol = async (name: string, args: Record<string, unknown>) => {
      const { status, text } = await page.evaluate(
        async ({ name, args, token }) => {
          const reply = await fetch("/mcp", {
            method: "POST",
            credentials: "omit",
            headers: {
              authorization: "Bearer " + token,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 29,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          });
          return { status: reply.status, text: await reply.text() };
        },
        { name, args, token },
      );
      expect(status).toBe(200);
      const record = text.trimStart().startsWith("{")
        ? text
        : text
            .split(/\r?\n/)
            .find((line) => line.startsWith("data: "))
            ?.slice(6);
      if (!record) throw new Error("Missing local histogram MCP reply");
      const reply = JSON.parse(record) as {
        id: number;
        error?: unknown;
        result?: {
          isError?: boolean;
          structuredContent?: { data?: unknown; items?: unknown };
          content?: { text?: string }[];
        };
      };
      expect(reply.id).toBe(29);
      expect(reply.error).toBeUndefined();
      return reply.result;
    };
    const subject = { type: "sites", siteIds: [a, b] };
    const timeRange = {
      kind: "absolute",
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      timeZone: "UTC",
    };
    const pageObservations = {
      field: "page.path",
      operator: "eq",
      value: " " + qualifiedPath + " ",
    };
    const qualifierDiscovery = {
      field: "page.path",
      operator: "eq",
      normalization: "trim",
      comparison: "case-sensitive",
      stage: "before-entity-grouping",
      candidateBudget: "all-report-pages",
    };
    const observationScope = qualified
      ? { observationScope: "matching-report-pages" }
      : {};
    const expectations = [
      {
        id: "session.observed_views_histogram",
        grain: "session",
        measured: qualified
          ? {
              observedSessionCount: 2,
              buckets: { one: 1, two: 1, threeToFive: 0, sixPlus: 0 },
            }
          : {
              observedSessionCount: 5,
              buckets: { one: 3, two: 1, threeToFive: 1, sixPlus: 0 },
            },
        empty: { observedSessionCount: 0, reason: "no_observed_sessions" },
      },
      {
        id: "visitor.observed_sessions_histogram",
        grain: "visitor",
        measured: qualified
          ? {
              observedVisitorCount: 3,
              buckets: { zero: 1, one: 2, two: 0, threePlus: 0 },
            }
          : {
              observedVisitorCount: 3,
              buckets: { zero: 1, one: 0, two: 1, threePlus: 1 },
            },
        empty: { observedVisitorCount: 0, reason: "no_observed_visitors" },
      },
    ] as const;
    const capability = expectations.map(({ id, grain }) => ({
      id,
      grain,
      shape: "histogram",
      evidence: "report-only",
      outsideReport: "unknown",
      additiveAcrossTime: false,
      ...(qualified ? { pageObservations: qualifierDiscovery } : {}),
    }));
    const expectedCapabilities = expect.arrayContaining(
      capability.map((fields) => expect.objectContaining(fields)),
    );
    const discovery = await rest({ mode: "discover", subject });
    expect(discovery.status).toBe(200);
    expect(discovery.payload.data).toMatchObject({
      capabilities: expectedCapabilities,
    });
    expect(
      (
        await protocol("discover", {
          type: "capability",
          scopedExplore: { subject },
        })
      )?.structuredContent,
    ).toMatchObject({ items: expectedCapabilities });

    for (const { id, grain, measured, empty } of expectations) {
      const query = {
        capability: id,
        timeRange,
        ...(qualified ? { pageObservations } : {}),
      };
      for (const mode of ["validate", "explain", "execute"] as const) {
        const request = { mode, subject, query };
        const response = await rest(request);
        expect(response.status).toBe(200);
        expect(response.payload.data).toMatchObject({
          mode,
          subjectType: "sites",
          ...observationScope,
          capability: {
            id,
            grain,
            shape: "histogram",
            ...(qualified ? { pageObservations: qualifierDiscovery } : {}),
          },
          ...(mode === "validate"
            ? { valid: true }
            : mode === "explain"
              ? { plannedFactStatements: 1, checksFactVolumeAtExecution: true }
              : { status: "observed", ...measured }),
        });
        expect(JSON.stringify(response.payload.data)).not.toMatch(
          /dag-private-fixture|dag-private-qualified-path|site_pk|session_id|visitor_id|candidate_pages/i,
        );
        const mcp = await protocol("query_scoped_explore", { request });
        expect(mcp?.isError).not.toBe(true);
        expect(mcp?.structuredContent?.data).toEqual(response.payload.data);
      }
      const noData = {
        mode: "execute",
        subject,
        query: {
          ...query,
          ...(qualified
            ? {
                pageObservations: {
                  ...pageObservations,
                  value: "/dag-no-matching-page",
                },
              }
            : {
                timeRange: {
                  ...timeRange,
                  from: new Date(end + 1).toISOString(),
                  to: new Date(end + 1001).toISOString(),
                },
              }),
        },
      };
      const emptyResult = await rest(noData);
      expect(emptyResult.status).toBe(200);
      expect(emptyResult.payload.data).toMatchObject({
        status: "empty",
        ...observationScope,
        buckets: null,
        ...empty,
      });
      expect(
        (await protocol("query_scoped_explore", { request: noData }))
          ?.structuredContent?.data,
      ).toEqual(emptyResult.payload.data);

      const denied = {
        mode: "execute",
        subject: { type: "sites", siteIds: [a, c] },
        query,
      };
      const deniedRest = await rest(denied);
      expect(deniedRest.status).toBe(404);
      expect(deniedRest.payload).toMatchObject({
        error: { code: "resource_not_found" },
      });
      const deniedMcp = await protocol("query_scoped_explore", {
        request: denied,
      });
      expect(deniedMcp?.isError).toBe(true);
      expect(deniedMcp?.structuredContent).toEqual(
        JSON.parse(deniedMcp?.content?.[0]?.text ?? "{}"),
      );
      expect(JSON.parse(deniedMcp?.content?.[0]?.text ?? "{}")).toMatchObject({
        code: "unavailable",
      });
      expect(JSON.stringify(deniedMcp)).not.toContain(c);
      if (qualified) {
        expect(JSON.stringify(deniedRest.payload)).not.toContain(c);
        expect(JSON.stringify(deniedRest.payload)).not.toContain(qualifiedPath);
        expect(JSON.stringify(deniedMcp)).not.toContain(qualifiedPath);
        expect(JSON.stringify(emptyResult.payload)).not.toContain(
          "/dag-no-matching-page",
        );
      }
    }
  }

  test("DAG A1 targeted Event: saved cards keep ordinary and system counts distinct", async ({
    baseURL,
    browser,
    page,
  }) => {
    test.setTimeout(180_000);
    const slug = "a1-targeted-event";
    const teamOwner = slug + "-team-owner";
    const dashboardOwner = slug + "-dashboard-owner";
    const password = "a1-event-fixture-only";
    const cardId = "event-scalar";
    const cardTitle = "Selected event count";
    const teamPath = "/en/app/" + slug + "-team";
    await signIn(page, "admin", context.adminPassword);
    const createOwner = async (username: string, teamSlug: string) => {
      const result = await apiRequest<User & { team: Team }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          username,
          email: username + "@example.test",
          name: username,
          password,
          systemRole: "user",
          teamName: teamSlug,
          teamSlug,
        },
      );
      expect(result.status, JSON.stringify(result.payload)).toBe(200);
      return result.payload.data!;
    };
    const { team } = await createOwner(teamOwner, slug + "-team");
    const { id: ownerId } = await createOwner(dashboardOwner, slug + "-owner");
    const createSite = async (name: string) => {
      const result = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "Event " + name,
          domain: slug + "-" + name.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(result.status, JSON.stringify(result.payload)).toBe(200);
      return result.payload.data!.id;
    };
    const a = await createSite("A");
    const b = await createSite("B");
    const c = await createSite("C");
    const hour = 3_600_000;
    const baseHour = Math.floor(Date.now() / hour);
    const from = (baseHour - 8) * hour + 15 * 60_000;
    const to = from + hour;
    const rolledHour = baseHour - 48;
    const rolledFrom = rolledHour * hour;
    const rolledTo = rolledFrom + hour;
    const records = [
      {
        id: "34567890-1234-4234-8234-123456789ae1",
        title: "A1 ordinary event fixture",
        targets: ["custom:@purchase"],
        from,
        to,
        original: 2,
      },
      {
        id: "34567890-1234-4234-8234-123456789ae2",
        title: "A1 system event fixture",
        targets: [{ name: "@purchase", system: true }],
        from,
        to,
        original: 1,
      },
      {
        id: "34567890-1234-4234-8234-123456789ae3",
        title: "A1 unchanged all events fixture",
        targets: undefined,
        from: rolledFrom,
        to: rolledTo,
        original: 41,
      },
    ] as const;
    const configFor = (record: (typeof records)[number]) => ({
      version: 2,
      defaults: { range: { preset: "7d" } },
      layout: { baseColumns: 6, items: [{ cardId, size: "cube" }] },
      cards: [
        {
          id: cardId,
          title: cardTitle,
          queries: [
            {
              kind: "explore",
              id: "event-count",
              source: { type: "site", siteId: a },
              context: {
                filterMode: "inherit",
                comparison: "never",
                range: { preset: "custom", from: record.from, to: record.to },
              },
              definition: {
                source: "event",
                grain: "event",
                ...(record.targets ? { eventTargets: record.targets } : {}),
                measures: [
                  { id: "events", operation: "count", entity: "event" },
                ],
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: {
              value: [{ datasetId: "event-count", fieldId: "events" }],
            },
          },
        },
      ],
    });
    const sitePk = (id: string) =>
      "(SELECT site_pk FROM site_identities WHERE site_id=" + sqlText(id) + ")";
    const customId = (id: string) =>
      "(SELECT id FROM event_names WHERE owner_scope=" +
      sitePk(id) +
      " AND name='@purchase')";
    const event = (
      site: string,
      id: string,
      at: number,
      source: "browser" | "server" | "internal",
      system = false,
      visitId?: string,
    ) => {
      const props = system
        ? JSON.stringify({ orderId: id, amountMinor: 125, currency: "USD" })
        : "{}";
      return (
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes) VALUES (" +
        [
          sitePk(site),
          sqlText(id),
          system ? -1 : customId(site),
          at,
          at,
          sqlText(source),
          visitId ? sqlText(visitId) : "NULL",
          sqlText(props),
          system ? 4 : 1,
          Buffer.byteLength(props),
        ].join(",") +
        ");"
      );
    };
    const linkedVisit = slug + "-linked-before-window";
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [a, b, c].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        "INSERT INTO event_names(site_pk,name) VALUES " +
          [a, b, c].map((id) => "(" + sitePk(id) + ",'@purchase')").join(",") +
          ";",
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (" +
          [
            sitePk(a),
            sqlText(a),
            sqlText(linkedVisit),
            sqlText("fixture-session"),
            sqlText("fixture-visitor"),
            sqlText("/earlier"),
            from - 5000,
            from - 1000,
            "'complete'",
            "'fixture.example.test'",
          ].join(",") +
          ");",
        event(a, "same-local", from, "browser", false, linkedVisit),
        event(a, "ordinary-a", from + 1, "server"),
        event(b, "same-local", from + 2, "server"),
        event(a, "system-a", from + 3, "internal", true),
        event(b, "system-b1", from + 4, "server", true),
        event(b, "system-b2", from + 5, "server", true),
        event(b, "system-b3", from + 6, "internal", true),
        event(c, "ordinary-excluded", from + 1, "server"),
        event(c, "system-excluded", from + 1, "internal", true),
        event(a, "ordinary-too-early", from - 1, "server"),
        event(a, "ordinary-at-exclusive", to, "server"),
        event(b, "system-at-exclusive", to, "internal", true),
        // An old complete hourly total deliberately has no retained raw rows.
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour) VALUES (" +
          sitePk(a) +
          "," +
          rolledHour +
          ");",
        "INSERT INTO event_hourly_rollups(site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms) VALUES (" +
          [sitePk(a), customId(a), rolledHour, 41, 1, rolledTo].join(",") +
          ");",
        ...records.map(
          (record) =>
            "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(" +
            [
              sqlText(record.id),
              sqlText(ownerId),
              sqlText(team.id),
              "'private'",
              sqlText(record.title),
              sqlText(JSON.stringify(configFor(record))),
              2,
              1,
            ].join(",") +
            ");",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);
    const manager = await browser.newContext({ baseURL });
    try {
      const memberPage = await manager.newPage();
      await signIn(memberPage, "admin", context.adminPassword);
      const membership = await apiRequest<Member>(
        memberPage,
        "POST",
        "/api/private/admin/members",
        {
          teamId: team.id,
          identifier: dashboardOwner,
          role: "member",
          siteIds: [a, b],
        },
      );
      expect(membership.status, JSON.stringify(membership.payload)).toBe(200);
      expect(membership.payload.data).toMatchObject({
        userId: ownerId,
        siteIds: [a, b],
      });
      await signIn(page, dashboardOwner, password);
      for (const record of records) {
        const dashboardPath = teamPath + "/dashboards/" + record.id;
        const detailPath = "/api/private/dashboards/" + record.id;
        const getDetail = () =>
          apiRequest<{ dashboard: { config: ReturnType<typeof configFor> } }>(
            page,
            "GET",
            detailPath + "?configVersion=2",
          );
        const verify = async (value: number) => {
          await expect(
            page.getByRole("heading", { name: cardTitle, exact: true }),
          ).toBeVisible();
          await expect(page.locator("[data-canvas-scalar-display]")).toHaveText(
            String(value),
          );
          const result = await apiRequest<{ data: unknown }>(
            page,
            "GET",
            detailPath + "?configVersion=2&view=data&cardId=" + cardId,
          );
          expect(result.status).toBe(200);
          expect(result.payload.data).toMatchObject({
            status: "ok",
            queriesExecuted: 1,
            queryLimit: 8,
            referenceDatasets: [],
            datasets: [
              {
                id: "event-count",
                rows: [{ values: { events: { kind: "value", value } } }],
                totals: { events: { kind: "value", value } },
                metadata: {
                  factSource: "event",
                  grain: "event",
                  precision: "exact",
                  provenance: record.targets ? "raw" : "rollup",
                  completeness: "complete",
                  window: { fromMs: record.from, toMs: record.to },
                },
              },
            ],
          });
        };

        await page.goto(dashboardPath, { waitUntil: "domcontentloaded" });
        const original = await getDetail();
        expect(original.status).toBe(200);
        expect(original.payload.dashboard).toMatchObject({
          configVersion: 2,
          storedConfigVersion: 2,
          revision: 1,
          config: {
            version: 2,
            cards: [
              { id: cardId, queries: configFor(record).cards[0]!.queries },
            ],
          },
        });
        await verify(record.original);
        await page.reload({ waitUntil: "domcontentloaded" });
        await verify(record.original);
        expect((await getDetail()).payload.dashboard).toEqual(
          original.payload.dashboard,
        );
      }
    } finally {
      await manager.close();
    }
  });

  test("DAG A4 private V2 native metric-list owner draft", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This Canvas preview fixture needs a local Worker.");

    const slug = "dag-a4-native-draft";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    const cardId = "a4-metric-list";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "A4 owner preview",
        password,
        systemRole: "user",
        teamName: "A4 metric preview",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    async function makeSite(label: "A" | "B") {
      const result = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "A4 draft " + label,
          domain: slug + "-" + label.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(result.status, JSON.stringify(result.payload)).toBe(200);
      return result.payload.data!.id;
    }
    const a = await makeSite("A");
    const b = await makeSite("B");
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(clock.status).toBe(200);
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const at = present - 60_000;
    const reportFrom = present - 600_000;
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES (" +
          sqlText(a) +
          "),(" +
          sqlText(b) +
          ");",
        ...(
          [
            ["a1", a, at],
            ["a2", a, at + 1],
            ["a3", a, at + 2],
            ["b1", b, at],
            ["b-outside", b, present],
          ] as const
        ).map(
          ([suffix, siteId, timestamp]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) " +
            "SELECT site_pk,site_id," +
            [
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              "'/'",
              timestamp,
              timestamp,
              "'complete'",
              "'fixture.test'",
            ].join(",") +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const visit = (id: string, siteId: string) => ({
      kind: "explore",
      id,
      source: { type: "site", siteId },
      // The suite's frozen Worker clock need not match Chromium's wall clock.
      // Both existing fixed binding ranges describe the exact seeded window.
      context: {
        filterMode: "inherit",
        range: { preset: "custom", from: reportFrom, to: present },
      },
      definition: {
        source: "visit",
        measures: [{ id: "Views", operation: "metric", metric: "views" }],
      },
    });
    const config = {
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: { baseColumns: 6, items: [{ cardId, size: "fat" }] },
      cards: [
        {
          id: cardId,
          title: "A4 Draft Visits",
          queries: [visit("First", a), visit("Second", b)],
          transforms: [
            {
              kind: "project",
              id: "Left",
              inputs: ["First"],
              params: {
                fields: [{ fieldId: "Views", as: "SiteA", label: "Site A" }],
              },
            },
            {
              kind: "align",
              id: "Both",
              inputs: ["Left", "Second"],
              params: {
                mode: "inner",
                matchAbsent: "never",
                broadcast: "right",
                keys: [],
                rightFields: [{ fieldId: "Views", as: "SiteB" }],
              },
            },
          ],
          visualization: {
            mode: "preset",
            presetId: "metric-list",
            presetVersion: 1,
            bindings: {
              values: [
                { datasetId: "Both", fieldId: "SiteA" },
                { datasetId: "Both", fieldId: "SiteB" },
              ],
            },
          },
        },
      ],
    };
    await signIn(page, username, password);
    const created = await apiRequest<{
      dashboard: { id: string; revision: number; config: unknown };
    }>(page, "POST", "/api/private/dashboards", {
      teamId: team.id,
      name: "A4 native draft preview",
      visibility: "private",
      config,
    });
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const detail = () =>
      apiRequest<{ dashboard: unknown }>(
        page,
        "GET",
        detailPath + "?configVersion=2",
      );
    const before = await detail();
    expect(before.status).toBe(200);
    expect(before.payload.dashboard).toMatchObject({ revision: 1, config });
    const changes: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === detailPath && request.method() === "PATCH")
        changes.push(request.method());
    });
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      {
        waitUntil: "domcontentloaded",
      },
    );
    const card = page.locator('[data-card-id="' + cardId + '"]');
    await expect(card.locator("[data-canvas-scalar-display]")).toHaveText([
      "3",
      "1",
    ]);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const pending = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "POST" &&
        url.pathname === detailPath &&
        url.searchParams.get("view") === "data" &&
        url.searchParams.get("cardId") === cardId
      );
    });
    await card
      .locator('section[data-slot="card"]')
      .dblclick({ timeout: 10_000 });
    const preview = await pending;
    expect(preview.status()).toBe(200);
    expect(preview.request().postDataJSON()).toMatchObject({ config });
    const payload = await preview.json();
    expect(payload.data).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      queries: [
        { queryId: "First", status: "ok" },
        { queryId: "Second", status: "ok" },
      ],
      datasets: [
        { id: "First" },
        { id: "Second" },
        { id: "Left" },
        {
          id: "Both",
          metadata: { window: { fromMs: reportFrom, toMs: present } },
          rows: [
            {
              key: [],
              values: {
                SiteA: { kind: "value", value: 3 },
                SiteB: { kind: "value", value: 1 },
              },
            },
          ],
        },
      ],
      referenceDatasets: [],
      transformIssues: [],
    });
    const editor = page.getByRole("dialog", { name: "Edit card", exact: true });
    const rendered = editor.locator(
      "[data-card-editor-preview] [data-canvas-scalar-display]",
    );
    await expect(rendered).toHaveText(["3", "1"]);
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    expect(changes).toEqual([]);
    const after = await detail();
    expect(after.status).toBe(200);
    expect(after.payload.dashboard).toEqual(before.payload.dashboard);
  });

  test("DAG A5 append, conditional and weighted summaries are authored, saved and read back from D1", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This Canvas summary fixture needs a local Worker.");

    const slug = "dag-a5-summaries";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "A5 summaries",
        password,
        systemRole: "user",
        teamName: "A5 summaries",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    const createdSite = await apiRequest<{ id: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        teamId: team.id,
        name: "A5 summaries",
        domain: slug + ".example.test",
        publicEnabled: false,
      },
    );
    expect(createdSite.status, JSON.stringify(createdSite.payload)).toBe(200);
    const siteId = createdSite.payload.data!.id;
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const from = present - 600_000;
    // Country means are 9000, 1000 and 3000 ms over 1, 3 and 1 visits. Their
    // plain average is 4333 ms; the true mean of the five visits is 3000 ms.
    const facts = [
      ["ca", "CA", 9000, present - 60_000],
      ["de-1", "DE", 500, present - 60_000],
      ["de-2", "DE", 1000, present - 60_000],
      ["de-3", "DE", 1500, present - 60_000],
      ["us", "US", 3000, present - 60_000],
      ["outside", "DE", 90_000, present],
    ] as const;
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES (" +
          sqlText(siteId) +
          ");",
        ...facts.map(
          ([suffix, country, duration, timestamp]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,duration_ms,status,hostname,country) " +
            "SELECT site_pk,site_id," +
            [
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              "'/'",
              timestamp,
              timestamp,
              duration,
              "'complete'",
              "'fixture.test'",
              sqlText(country),
            ].join(",") +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const makeCard = (id: string, title: string, branches: unknown[]) => ({
      id,
      title,
      queries: [
        {
          kind: "explore",
          id: "Countries",
          source: { type: "site", siteId },
          context: {
            filterMode: "inherit",
            range: { preset: "custom", from, to: present },
          },
          definition: {
            source: "visit",
            dimensions: [
              { id: "country", field: { kind: "visit", field: "country" } },
            ],
            measures: [
              { id: "visits", operation: "metric", metric: "views" },
              {
                id: "mean",
                operation: "avg",
                field: { kind: "visit", field: "durationMs" },
              },
            ],
          },
        },
      ],
      transforms: [
        ...branches,
        {
          kind: "group",
          id: "start",
          inputs: ["Countries"],
          params: { keys: [], measures: [{ as: "n", operator: "countRows" }] },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "start", fieldId: "n" }] },
      },
    });
    const without = (id: string, country: string) => ({
      kind: "filter",
      id,
      inputs: ["Countries"],
      params: {
        mode: "all",
        predicates: [{ fieldId: "country", operator: "ne", value: country }],
      },
    });
    const config = {
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: [
          { cardId: "stacked", size: "fat" },
          { cardId: "weighted", size: "fat" },
        ],
      },
      cards: [
        makeCard("stacked", "Stacked countries", [
          without("noUs", "US"),
          without("noCa", "CA"),
        ]),
        makeCard("weighted", "Weighted duration", []),
      ],
    };
    await signIn(page, username, password);
    const created = await apiRequest<{ dashboard: { id: string } }>(
      page,
      "POST",
      "/api/private/dashboards",
      { teamId: team.id, name: "A5 summaries", visibility: "private", config },
    );
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const detail = detailPath + "?configVersion=2";
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      { waitUntil: "domcontentloaded" },
    );

    const cardOf = (id: string) => page.locator('[data-card-id="' + id + '"]');
    const metricOf = (id: string) =>
      cardOf(id).locator("[data-canvas-scalar-display]");
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    const steps = dialog.locator('[data-editor-section="pipeline"]');
    const previewed = dialog.locator(
      "[data-card-editor-preview] [data-canvas-scalar-display]",
    );
    const choose = async (label: string, option: string | RegExp, nth = 0) => {
      await editorSettled(dialog);
      await steps
        .getByRole("combobox", { name: label, exact: true })
        .nth(nth)
        .click();
      const choice = page
        .getByRole("listbox")
        .filter({ visible: true })
        .last()
        .getByRole("option", {
          name: option,
          exact: typeof option === "string",
        });
      await choice.click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    };
    const fill = (label: string, value: string, nth = 0) =>
      steps.getByLabel(label, { exact: true }).nth(nth).fill(value);
    const press = (name: string) =>
      steps.getByRole("button", { name, exact: true }).click();
    const bind = async (option: RegExp) => {
      await editorSettled(dialog);
      await dialog
        .locator('[data-editor-section="mapping"]')
        .getByRole("combobox", { name: "Value", exact: true })
        .click();
      await page.getByRole("option", { name: option }).click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    };
    const open = async (id: string) => {
      await cardOf(id).locator('section[data-slot="card"]').dblclick();
      await expect(dialog).toBeVisible();
      await expect(previewed).toHaveCount(1);
    };
    const done = async () => {
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
      await expect(dialog).toBeHidden();
    };

    await expect(metricOf("stacked")).toHaveText("3");
    await expect(metricOf("weighted")).toHaveText("3");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    // Append two overlapping selections, then count one country's occurrences.
    await open("stacked");
    await press("Add calculation");
    await choose("Calculation", "Append rows");
    await choose("Left data", "Step 1");
    await choose("Right data", "Step 2");
    await press("Add");
    const appended = steps.getByText(/Step 4 .*Append rows/);
    await expect(appended).toBeVisible();
    await dialog.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(appended).toHaveCount(0);
    await dialog.getByRole("button", { name: "Redo", exact: true }).click();
    await expect(appended).toBeVisible();
    await press("Add calculation");
    await choose("Calculation", "Group and summarize");
    await choose("Summarize as", "Row count");
    await fill("Result field name", "occurrences");
    await press("Add summary");
    await choose("Summarize as", "Row count", 1);
    await fill("Result field name", "germany", 1);
    await choose("Rows to include 2", "Only rows that match");
    await choose("Condition field 2 · 1", /country/i);
    await fill("Value", "DE");
    await press("Add");
    await expect(steps.getByText(/Step 5 .*Group and summarize/)).toBeVisible();
    await bind(/germany/);
    await expect(previewed).toHaveText("2");
    await done();

    await open("weighted");
    await press("Add calculation");
    await choose("Calculation", "Group and summarize");
    await choose("Input data", "Data 1");
    await choose("Summarize as", "Weighted average");
    await choose("Field 1", /mean/);
    await choose("Weight by 1", /visits/);
    await fill("Result field name", "duration");
    await press("Add");
    await bind(/duration/);
    await expect(previewed).toHaveText(/^3(?:\.0+)?\s?s$/);
    await done();

    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === detailPath,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patch).status()).toBe(200);

    type Saved = {
      dashboard: {
        revision: number;
        config: { cards: { id: string; transforms: { id: string }[] }[] };
      };
    };
    const stored = (await apiRequest<Saved>(page, "GET", detail)).payload
      .dashboard!;
    expect(stored.revision).toBe(2);
    const [stacked, weighted] = stored.config.cards;
    const [union, counted] = stacked!.transforms.slice(3);
    expect(union).toMatchObject({
      kind: "union",
      inputs: ["noUs", "noCa"],
      params: { mode: "append" },
    });
    expect(counted).toMatchObject({
      kind: "group",
      inputs: [union!.id],
      params: {
        keys: [],
        measures: [
          { as: "occurrences", operator: "countRows" },
          {
            as: "germany",
            operator: "countRows",
            where: {
              mode: "all",
              predicates: [{ fieldId: "country", operator: "eq", value: "DE" }],
            },
          },
        ],
      },
    });
    expect(weighted!.transforms[1]).toMatchObject({
      kind: "group",
      inputs: ["Countries"],
      params: {
        measures: [
          {
            as: "duration",
            operator: "weightedAvg",
            fieldId: "mean",
            weightFieldId: "visits",
          },
        ],
      },
    });
    const readRow = async (cardId: string, datasetId: string) => {
      const result = await apiRequest<{
        data: { datasets: { id: string; rows: { values: unknown }[] }[] };
      }>(page, "GET", detail + "&view=data&cardId=" + cardId);
      expect(result.status).toBe(200);
      return result.payload.data?.datasets.find(({ id }) => id === datasetId)
        ?.rows[0]?.values;
    };
    expect(await readRow("stacked", counted!.id)).toEqual({
      occurrences: { kind: "value", value: 4 },
      germany: { kind: "value", value: 2 },
    });
    expect(await readRow("weighted", weighted!.transforms[1]!.id)).toEqual({
      duration: { kind: "value", value: 3000 },
    });

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(metricOf("stacked")).toHaveText("2");
    await expect(metricOf("weighted")).toHaveText(/^3(?:\.0+)?\s?s$/);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await open("stacked");
    await expect(steps.getByText(/Step 4 .*Append rows/)).toBeVisible();
    await expect(previewed).toHaveText("2");
  });

  test("DAG A1 selected sites and a whole team are authored in an ordinary dashboard and read back from D1", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This cross-site Canvas fixture needs a local Worker.");

    const slug = "dag-a1-ordinary";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "A1 ordinary",
        password,
        systemRole: "user",
        teamName: "A1 ordinary",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    const addSite = async (name: string) => {
      const added = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name,
          domain: slug + "-" + name.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(added.status, JSON.stringify(added.payload)).toBe(200);
      return added.payload.data!.id;
    };
    const alpha = await addSite("Alpha");
    const beta = await addSite("Beta");
    const gamma = await addSite("Gamma");
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const from = present - 600_000;
    // The visitor "same" is on every site: one browser ID, three local people.
    const facts = [
      [alpha, "a1", "same", 1000, present - 60_000],
      [alpha, "a2", "same", 2000, present - 60_000],
      [alpha, "a3", "ann", 3000, present - 60_000],
      [beta, "b1", "same", 10_000, present - 60_000],
      [gamma, "g1", "same", 4000, present - 60_000],
      [gamma, "g2", "gus", 4000, present - 60_000],
      [beta, "outside", "late", 90_000, present],
    ] as const;
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [alpha, beta, gamma].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        ...facts.map(
          ([siteId, visit, visitor, duration, timestamp]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,duration_ms,status,hostname) " +
            "SELECT site_pk,site_id," +
            [
              sqlText(slug + "-" + visit),
              sqlText(slug + "-" + visitor),
              sqlText(slug + "-" + visitor),
              "'/'",
              timestamp,
              timestamp,
              duration,
              "'complete'",
              "'fixture.test'",
            ].join(",") +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const makeCard = (
      id: string,
      title: string,
      dimensions: unknown[],
      visualization: unknown,
    ) => ({
      id,
      title,
      queries: [
        {
          kind: "explore",
          id: "Visits",
          source: { type: "site", siteId: alpha },
          context: {
            filterMode: "inherit",
            range: { preset: "custom", from, to: present },
          },
          definition: {
            source: "visit",
            dimensions,
            measures: [
              { id: "visitors", operation: "metric", metric: "visitors" },
              {
                id: "mean",
                operation: "avg",
                field: { kind: "visit", field: "durationMs" },
              },
            ],
          },
        },
      ],
      transforms: [],
      visualization,
    });
    const ref = (fieldId: string) => ({ datasetId: "Visits", fieldId });
    const config = {
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: [
          { cardId: "people", size: "fat" },
          { cardId: "sites", size: "fat" },
        ],
      },
      cards: [
        makeCard("people", "People", [], {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [ref("visitors")] },
        }),
        makeCard(
          "sites",
          "By site",
          [{ id: "site", field: { kind: "visit", field: "site" } }],
          {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {
              dimensions: [ref("site")],
              measures: [ref("visitors"), ref("mean")],
            },
          },
        ),
      ],
    };
    await signIn(page, username, password);
    const created = await apiRequest<{ dashboard: { id: string } }>(
      page,
      "POST",
      "/api/private/dashboards",
      { teamId: team.id, name: "A1 ordinary", visibility: "private", config },
    );
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const detail = detailPath + "?configVersion=2";
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      { waitUntil: "domcontentloaded" },
    );

    const cardOf = (id: string) => page.locator('[data-card-id="' + id + '"]');
    const people = cardOf("people").locator("[data-canvas-scalar-display]");
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    const preview = dialog.locator("[data-card-editor-preview]");
    const chooseSource = async (option: string) => {
      await dialog
        .getByRole("combobox", { name: "Source", exact: true })
        .click();
      await page.getByRole("option", { name: option, exact: true }).click();
    };
    const open = async (id: string) => {
      await cardOf(id).locator('section[data-slot="card"]').dblclick();
      await expect(dialog).toBeVisible();
    };
    const done = async () => {
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
      await expect(dialog).toBeHidden();
    };

    await expect(people).toHaveText("2");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    // One site, then two chosen ones, then a different pair.
    await open("people");
    const figure = preview.locator("[data-canvas-scalar-display]");
    await expect(figure).toHaveText("2");
    await chooseSource("A1 ordinary · Selected sites");
    const chosen = dialog.getByRole("group", {
      name: "Selected sites",
      exact: true,
    });
    const box = (name: string) =>
      chosen.getByRole("checkbox", { name, exact: true });
    await expect(box("Alpha")).toBeChecked();
    await expect(box("Alpha")).toBeDisabled();
    // Reach Alpha and Gamma whichever site the set started with.
    if (await box("Beta").isChecked()) await box("Gamma").click();
    else await box("Beta").click();
    await expect(figure).toHaveText("5");
    await box("Beta").click();
    await expect(figure).toHaveText("4");
    await done();

    await open("sites");
    await chooseSource("A1 ordinary · Whole team");
    for (const name of ["Alpha", "Beta", "Gamma"])
      await expect(preview.getByText(name, { exact: true })).toBeVisible();
    await expect(preview.getByText(alpha)).toHaveCount(0);
    await done();

    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === detailPath,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patch).status()).toBe(200);

    type Saved = {
      dashboard: {
        revision: number;
        config: { cards: { queries: { source: unknown }[] }[] };
      };
    };
    const stored = (await apiRequest<Saved>(page, "GET", detail)).payload
      .dashboard!;
    expect(stored.revision).toBe(2);
    expect(
      stored.config.cards.map(({ queries }) => queries[0]!.source),
    ).toEqual([
      { type: "sites", siteIds: [alpha, gamma] },
      { type: "team", teamId: team.id },
    ]);
    const rowsOf = async (cardId: string) => {
      const result = await apiRequest<{
        data: {
          datasets: {
            id: string;
            rows: { values: Record<string, unknown> }[];
          }[];
        };
      }>(page, "GET", detail + "&view=data&cardId=" + cardId);
      expect(result.status).toBe(200);
      return result.payload
        .data!.datasets.find(({ id }) => id === "Visits")!
        .rows.map(({ values }) => values);
    };
    const value = (item: unknown) => ({ kind: "value", value: item });
    // Two visitors per site: "same" is a different person on each.
    expect(await rowsOf("people")).toEqual([
      // Five visits of 1, 2, 3, 4 and 4 seconds.
      { visitors: value(4), mean: value(2800) },
    ]);
    const bySite = await rowsOf("sites");
    expect(bySite).toHaveLength(3);
    expect(bySite).toEqual(
      expect.arrayContaining([
        { site: value(alpha), visitors: value(2), mean: value(2000) },
        { site: value(beta), visitors: value(1), mean: value(10_000) },
        { site: value(gamma), visitors: value(2), mean: value(4000) },
      ]),
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(people).toHaveText("4");
    for (const name of ["Alpha", "Beta", "Gamma"])
      await expect(
        cardOf("sites").getByText(name, { exact: true }),
      ).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await open("people");
    await expect(box("Gamma")).toBeChecked();
    await expect(box("Beta")).not.toBeChecked();
    await expect(figure).toHaveText("4");
  });

  test("DAG A2 Session and Visitor cards are authored, saved and read back from D1", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This Session Canvas fixture needs a local Worker.");

    const slug = "dag-a2-entities";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "A2 entities",
        password,
        systemRole: "user",
        teamName: "A2 entities",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    const addSite = async (name: string) => {
      const added = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name,
          domain: slug + "-" + name.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(added.status, JSON.stringify(added.payload)).toBe(200);
      return added.payload.data!.id;
    };
    const alpha = await addSite("Alpha");
    const beta = await addSite("Beta");
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const from = present - 600_000;
    // Session "deep" is /in -> /out over three pages; "early" began before the
    // window. Session and visitor IDs repeat on the second site.
    const facts = [
      [alpha, "d1", "deep", "ann", "/in", 1000, from + 60_000],
      [alpha, "d2", "deep", "ann", "/mid", null, from + 90_000],
      [alpha, "d3", "deep", "ann", "/out", 3000, from + 120_000],
      [alpha, "s1", "shallow", "ann", "/in", 500, from + 300_000],
      [alpha, "e0", "early", "bob", "/before", 9000, from - 1],
      [alpha, "e1", "early", "bob", "/in", null, from],
      [beta, "b1", "deep", "ann", "/in", 2000, from + 60_000],
      [alpha, "late", "late", "cat", "/in", 1, present],
    ] as const;
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [alpha, beta].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        ...facts.map(
          ([siteId, visit, session, visitor, path, duration, timestamp]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,duration_ms,status,hostname) " +
            "SELECT site_pk,site_id," +
            [
              sqlText(slug + "-" + visit),
              sqlText(session),
              sqlText(visitor),
              sqlText(path),
              timestamp,
              timestamp,
              duration ?? "NULL",
              "'complete'",
              "'fixture.test'",
            ].join(",") +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const makeQuery = (source: unknown, definition: unknown) => ({
      kind: "explore",
      id: "Rows",
      source,
      context: {
        filterMode: "inherit",
        range: { preset: "custom", from, to: present },
      },
      definition,
    });
    const ref = (fieldId: string) => ({ datasetId: "Rows", fieldId });
    const metric = (id: string) => ({
      id,
      operation: "metric",
      metric: id,
    });
    const table = (dimensions: string[], measures: string[]) => ({
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: {
        dimensions: dimensions.map(ref),
        measures: measures.map(ref),
      },
    });
    const config = {
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: [
          { cardId: "depth", size: "fat" },
          { cardId: "exits", size: "fat" },
          { cardId: "people", size: "fat" },
        ],
      },
      cards: [
        {
          id: "depth",
          title: "Depth",
          queries: [
            makeQuery(
              { type: "site", siteId: alpha },
              {
                source: "visit",
                dimensions: [],
                measures: [metric("views")],
              },
            ),
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: { value: [ref("views")] },
          },
        },
        {
          id: "exits",
          title: "Exits",
          queries: [
            makeQuery(
              { type: "team", teamId: team.id },
              {
                source: "session",
                dimensions: [
                  { id: "exit", field: { kind: "session", field: "exitPage" } },
                ],
                measures: [
                  metric("sessions"),
                  metric("bounceRate"),
                  {
                    id: "time",
                    operation: "avg",
                    field: { kind: "session", field: "durationMs" },
                  },
                ],
              },
            ),
          ],
          transforms: [],
          visualization: table(["exit"], ["sessions", "bounceRate", "time"]),
        },
        {
          id: "people",
          title: "People",
          queries: [
            makeQuery(
              { type: "sites", siteIds: [alpha, beta] },
              {
                source: "visitor",
                dimensions: [
                  { id: "site", field: { kind: "visitor", field: "site" } },
                ],
                measures: [
                  metric("visitors"),
                  metric("sessions"),
                  {
                    id: "span",
                    operation: "max",
                    field: { kind: "visitor", field: "activeSpanMs" },
                  },
                ],
              },
            ),
          ],
          transforms: [],
          visualization: table(["site"], ["visitors", "sessions", "span"]),
        },
      ],
    };
    await signIn(page, username, password);
    const created = await apiRequest<{ dashboard: { id: string } }>(
      page,
      "POST",
      "/api/private/dashboards",
      { teamId: team.id, name: "A2 entities", visibility: "private", config },
    );
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const detail = detailPath + "?configVersion=2";
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      { waitUntil: "domcontentloaded" },
    );

    const cardOf = (id: string) => page.locator('[data-card-id="' + id + '"]');
    const depth = cardOf("depth").locator("[data-canvas-scalar-display]");
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    const figure = dialog.locator(
      "[data-card-editor-preview] [data-canvas-scalar-display]",
    );
    const choose = async (label: string, option: string | RegExp) => {
      await editorSettled(dialog);
      await dialog
        .getByRole("combobox", { name: label, exact: true })
        .first()
        .click();
      const choice = page
        .getByRole("listbox")
        .filter({ visible: true })
        .last()
        .getByRole("option", {
          name: option,
          exact: typeof option === "string",
        });
      await choice.click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    };
    const open = async (id: string) => {
      await cardOf(id).locator('section[data-slot="card"]').dblclick();
      await expect(dialog).toBeVisible();
    };

    await expect(depth).toHaveText("5");
    // The table names the site and shows the exit page of whole Sessions.
    await expect(
      cardOf("people").getByText("Beta", { exact: true }),
    ).toBeVisible();
    await expect(
      cardOf("exits").getByText("/out", { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await open("depth");
    await choose("Data type", "Session analysis");
    await expect(
      dialog.getByText("One row per session", { exact: false }),
    ).toBeVisible();
    await choose("Value", /Sessions/);
    await expect(figure).toHaveText("3");
    // Edits made within 600 ms of each other undo as one step.
    await page.waitForTimeout(700);
    await choose("Metric 1", "Average · Views");
    // Three, one and one page: "early" has only its page inside the window.
    await expect(figure).toHaveText(/^1\.6/);
    await dialog.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(figure).toHaveText("3");
    await dialog.getByRole("button", { name: "Redo", exact: true }).click();
    await expect(figure).toHaveText(/^1\.6/);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toBeHidden();
    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === detailPath,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patch).status()).toBe(200);

    type Saved = {
      dashboard: {
        config: { cards: { queries: { definition: unknown }[] }[] };
      };
    };
    const stored = (await apiRequest<Saved>(page, "GET", detail)).payload
      .dashboard!;
    expect(stored.config.cards[0]!.queries[0]!.definition).toMatchObject({
      source: "session",
      grain: "session",
      dimensions: [],
      measures: [
        { operation: "avg", field: { kind: "session", field: "views" } },
      ],
    });
    const rowsOf = async (cardId: string) => {
      const result = await apiRequest<{
        data: {
          datasets: {
            id: string;
            rows: { values: Record<string, unknown> }[];
          }[];
        };
      }>(page, "GET", detail + "&view=data&cardId=" + cardId);
      expect(result.status).toBe(200);
      return result.payload
        .data!.datasets.find(({ id }) => id === "Rows")!
        .rows.map(({ values }) => values);
    };
    const value = (item: unknown) => ({ kind: "value", value: item });
    expect(Object.values((await rowsOf("depth"))[0]!)).toEqual([value(5 / 3)]);
    const exits = await rowsOf("exits");
    expect(exits).toHaveLength(2);
    expect(exits).toEqual(
      expect.arrayContaining([
        // "shallow", "early" and Beta's "deep"; "early" has no known time.
        {
          exit: value("/in"),
          sessions: value(3),
          bounceRate: value(1),
          time: value(1250),
        },
        {
          exit: value("/out"),
          sessions: value(1),
          bounceRate: value(0),
          time: value(4000),
        },
      ]),
    );
    expect(await rowsOf("people")).toEqual(
      expect.arrayContaining([
        {
          site: value(alpha),
          visitors: value(2),
          sessions: value(3),
          span: value(240_000),
        },
        {
          site: value(beta),
          visitors: value(1),
          sessions: value(1),
          span: value(0),
        },
      ]),
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(depth).toHaveText(/^1\.6/);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await open("depth");
    await expect(
      dialog.getByRole("combobox", { name: "Data type", exact: true }).first(),
    ).toHaveText("Session analysis");
    await expect(figure).toHaveText(/^1\.6/);
  });

  test("DAG A5 a combined average and two named queries are authored, saved and read back from D1", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(180_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This Canvas fixture needs a local Worker.");

    const slug = "dag-a5-recombine";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "A5 recombine",
        password,
        systemRole: "user",
        teamName: "A5 recombine",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    const addSite = async (name: string) => {
      const added = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name,
          domain: slug + "-" + name.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(added.status, JSON.stringify(added.payload)).toBe(200);
      return added.payload.data!.id;
    };
    const alpha = await addSite("Alpha");
    const beta = await addSite("Beta");
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const from = present - 600_000;
    const anHour = 3_600_000;
    const firstHour = Math.floor(present / anHour) * anHour - 5 * anHour;
    // On Alpha the country means are 9000, 1000 and 3000 ms. Averaging them
    // gives 4333 ms and dividing by all seven visits gives 2143 ms; the five
    // visits with a known time average 3000 ms.
    const facts = [
      [alpha, "ca", "CA", 9000, present - 60_000],
      [alpha, "de-1", "DE", 500, present - 60_000],
      [alpha, "de-2", "DE", 1000, present - 60_000],
      [alpha, "de-3", "DE", 1500, present - 60_000],
      [alpha, "de-4", "DE", null, present - 60_000],
      [alpha, "us", "US", 3000, present - 60_000],
      [alpha, "fr", "FR", null, present - 60_000],
      [beta, "b-de", "DE", 700, present - 60_000],
      [beta, "b-us", "US", 800, present - 60_000],
      // Four hours with two visits, none, none and one.
      [beta, "h-1", "DE", 1, firstHour],
      [beta, "h-2", "DE", 1, firstHour + 1],
      [beta, "h-3", "DE", 1, firstHour + 3 * anHour],
    ] as const;
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          [alpha, beta].map((id) => "(" + sqlText(id) + ")").join(",") +
          ";",
        ...facts.map(
          ([siteId, suffix, country, duration, timestamp]) =>
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,duration_ms,status,hostname,country) " +
            "SELECT site_pk,site_id," +
            [
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              sqlText(slug + "-" + suffix),
              "'/'",
              timestamp,
              timestamp,
              duration ?? "NULL",
              "'complete'",
              "'fixture.test'",
              sqlText(country),
            ].join(",") +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";",
        ),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const makeQuery = (id: string, siteId: string, measures: unknown[]) => ({
      kind: "explore",
      id,
      source: { type: "site", siteId },
      context: {
        filterMode: "inherit",
        range: { preset: "custom", from, to: present },
      },
      definition: {
        source: "visit",
        dimensions: [
          { id: "country", field: { kind: "visit", field: "country" } },
        ],
        measures,
      },
    });
    const views = { id: "views", operation: "metric", metric: "views" };
    const time = (id: string, operation: string) => ({
      id,
      operation,
      field: { kind: "visit", field: "durationMs" },
    });
    const makeCard = (
      id: string,
      title: string,
      queries: ({ id: string } & Record<string, unknown>)[],
    ) => ({
      id,
      title,
      queries,
      transforms: [
        {
          kind: "group",
          id: "start",
          inputs: [queries[0]!.id],
          params: { keys: [], measures: [{ as: "n", operator: "countRows" }] },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "start", fieldId: "n" }] },
      },
    });
    const config = {
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: [
          { cardId: "average", size: "fat" },
          { cardId: "joined", size: "fat" },
          { cardId: "hours", size: "fat" },
        ],
      },
      cards: [
        makeCard("average", "Average time", [
          makeQuery("Countries", alpha, [
            time("known", "max"),
            time("total", "sum"),
          ]),
        ]),
        makeCard("joined", "Joined sites", [
          makeQuery("Here", alpha, [views]),
          makeQuery("There", beta, [views]),
        ]),
        makeCard("hours", "Visits per hour", [
          {
            ...makeQuery("Hours", beta, [views]),
            context: {
              filterMode: "inherit",
              range: {
                preset: "custom",
                from: firstHour,
                to: firstHour + 4 * anHour,
              },
            },
            definition: {
              source: "visit",
              dimensions: [
                { id: "at", field: { kind: "visit", field: "visitedAt" } },
              ],
              interval: "hour",
              measures: [views],
            },
          },
        ]),
      ],
    };
    await signIn(page, username, password);
    const created = await apiRequest<{ dashboard: { id: string } }>(
      page,
      "POST",
      "/api/private/dashboards",
      { teamId: team.id, name: "A5 recombine", visibility: "private", config },
    );
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const detail = detailPath + "?configVersion=2";
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      { waitUntil: "domcontentloaded" },
    );

    const cardOf = (id: string) => page.locator('[data-card-id="' + id + '"]');
    const metricOf = (id: string) =>
      cardOf(id).locator("[data-canvas-scalar-display]");
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    const steps = dialog.locator('[data-editor-section="pipeline"]');
    const previewed = dialog.locator(
      "[data-card-editor-preview] [data-canvas-scalar-display]",
    );
    const choose = async (label: string, option: string | RegExp, nth = 0) => {
      await editorSettled(dialog);
      await dialog
        .getByRole("combobox", { name: label, exact: true })
        .nth(nth)
        .click();
      const choice = page
        .getByRole("listbox")
        .filter({ visible: true })
        .last()
        .getByRole("option", {
          name: option,
          exact: typeof option === "string",
        });
      await choice.click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    };
    const fill = (label: string, value: string, nth = 0) =>
      steps.getByLabel(label, { exact: true }).nth(nth).fill(value);
    const press = (name: string) =>
      steps.getByRole("button", { name, exact: true }).click();
    const bind = async (option: RegExp) => {
      await editorSettled(dialog);
      await dialog
        .locator('[data-editor-section="mapping"]')
        .getByRole("combobox", { name: "Value", exact: true })
        .click();
      await page.getByRole("option", { name: option }).click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
    };
    const open = async (id: string) => {
      await cardOf(id).locator('section[data-slot="card"]').dblclick();
      await expect(dialog).toBeVisible();
      await expect(previewed).toHaveCount(1);
    };
    const done = async () => {
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
      await expect(dialog).toBeHidden();
    };
    const threeSeconds = /^3(?:\.0+)?\s?s$/;

    await expect(metricOf("average")).toHaveText("4");
    await expect(metricOf("joined")).toHaveText("4");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    // Count the visits whose time is known, then divide the totals.
    await open("average");
    await choose("Metric 1", /^Known values · /);
    await press("Add calculation");
    await choose("Calculation", "Group and summarize");
    await choose("Input data", "Data 1");
    await choose("Summarize as", "Combined ratio");
    await choose("Field 1", /sum|total/i);
    await choose("Divide by 1", /known/i);
    await fill("Result field name", "duration");
    await press("Add");
    await bind(/duration$/);
    await expect(previewed).toHaveText(threeSeconds);
    await done();

    // Two sites' separate queries, one below the other.
    await open("joined");
    await press("Add calculation");
    await choose("Calculation", "Append rows");
    await choose("Left data", "Data 1");
    await choose("Right data", "Data 2");
    await fill("Name for the left data", "Alpha");
    await fill("Name for the right data", "Beta");
    await fill("Result field name", "origin");
    await press("Add");
    await expect(steps.getByText(/Step 2 .*Append rows/)).toBeVisible();
    await press("Add calculation");
    await choose("Calculation", "Group and summarize");
    await choose("Summarize as", "Row count");
    await fill("Result field name", "fromBeta");
    await choose("Rows to include 1", "Only rows that match");
    await choose("Condition field 1 · 1", /origin/i);
    await fill("Value", "Beta");
    await press("Add");
    await bind(/fromBeta/);
    await expect(previewed).toHaveText("2");
    await done();

    // Hours without a visit count as zero in the average.
    await open("hours");
    await press("Add calculation");
    await choose("Calculation", "Fill in missing periods");
    await choose("Time field", /at/i);
    await press("Add");
    await expect(
      steps.getByText(/Step 2 .*Fill in missing periods/),
    ).toBeVisible();
    await press("Add calculation");
    await choose("Calculation", "Group and summarize");
    await choose("Input data", "Step 2");
    await choose("Summarize as", "Average");
    await choose("Field 1", /views/i);
    await fill("Result field name", "perHour");
    await press("Add");
    await bind(/Step 3/);
    await expect(previewed).toHaveText("0.75");
    await done();

    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === detailPath,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patch).status()).toBe(200);

    type Saved = {
      dashboard: {
        revision: number;
        config: {
          cards: {
            queries: { definition: { measures: unknown[] } }[];
            transforms: { id: string }[];
          }[];
        };
      };
    };
    const stored = (await apiRequest<Saved>(page, "GET", detail)).payload
      .dashboard!;
    expect(stored.revision).toBe(2);
    const [average, joined, hourly] = stored.config.cards;
    expect(average!.queries[0]!.definition.measures[0]).toMatchObject({
      operation: "count_present",
      field: { kind: "visit", field: "durationMs" },
    });
    const ratio = average!.transforms.at(-1)!;
    expect(ratio).toMatchObject({
      kind: "group",
      inputs: ["Countries"],
      params: { measures: [{ as: "duration", operator: "ratioOfSums" }] },
    });
    const [, union, counted] = joined!.transforms;
    expect(union).toMatchObject({
      kind: "union",
      inputs: ["Here", "There"],
      params: {
        mode: "append",
        source: { as: "origin", labels: ["Alpha", "Beta"] },
      },
    });
    const datasetsOf = async (cardId: string) => {
      const result = await apiRequest<{
        data: { datasets: { id: string; rows: { values: unknown }[] }[] };
      }>(page, "GET", detail + "&view=data&cardId=" + cardId);
      expect(result.status).toBe(200);
      return Object.fromEntries(
        result.payload.data!.datasets.map(({ id, rows }) => [
          id,
          rows.map(({ values }) => values),
        ]),
      );
    };
    const value = (item: unknown) => ({ kind: "value", value: item });
    const times = await datasetsOf("average");
    expect(times[ratio.id]).toEqual([{ duration: value(3000) }]);
    // The first summary is no longer shown, so a view leaves it out.
    expect(Object.keys(times).sort()).toEqual(["Countries", ratio.id].sort());
    const sites = await datasetsOf("joined");
    expect(sites[counted!.id]).toEqual([{ fromBeta: value(2) }]);
    expect(sites[union!.id]).toHaveLength(6);
    expect(sites[union!.id]).toEqual(
      expect.arrayContaining([
        { origin: value("Alpha"), country: value("DE"), views: value(4) },
        { origin: value("Beta"), country: value("DE"), views: value(1) },
      ]),
    );

    const [, filled, perHour] = hourly!.transforms;
    expect(filled).toMatchObject({
      kind: "gapFill",
      inputs: ["Hours"],
      params: { timeField: "at", missing: "empty" },
    });
    const periods = await datasetsOf("hours");
    expect(periods.Hours).toHaveLength(2);
    expect(periods[filled!.id]).toEqual(
      [2, 0, 0, 1].map((n, i) => ({
        at: value(firstHour + i * anHour),
        views: value(n),
      })),
    );
    expect(periods[perHour!.id]).toEqual([{ perHour: value(0.75) }]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(metricOf("average")).toHaveText(threeSeconds);
    await expect(metricOf("joined")).toHaveText("2");
    await expect(metricOf("hours")).toHaveText("0.75");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await open("joined");
    await expect(steps.getByText(/Step 2 .*Append rows/)).toBeVisible();
    await expect(previewed).toHaveText("2");
  });

  test("DAG Golden 6 a failed step leaves independent results on screen, is named in the editor and can be replaced", async ({
    baseURL,
    page,
  }) => {
    test.setTimeout(120_000);
    if (
      !baseURL ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
    )
      throw new Error("This Canvas fixture needs a local Worker.");

    const slug = "dag-golden-6";
    const username = slug + "-owner";
    const password = slug + "-local-password";
    await signIn(page, "admin", context.adminPassword);
    const owner = await apiRequest<User & { team: Team }>(
      page,
      "POST",
      "/api/private/admin/users",
      {
        username,
        email: username + "@example.test",
        name: "Golden 6",
        password,
        systemRole: "user",
        teamName: "Golden 6",
        teamSlug: slug,
      },
    );
    expect(owner.status, JSON.stringify(owner.payload)).toBe(200);
    const { team } = owner.payload.data!;
    const site = await apiRequest<{ id: string }>(
      page,
      "POST",
      "/api/private/admin/sites",
      {
        teamId: team.id,
        name: "Golden 6",
        domain: slug + ".example.test",
        publicEnabled: false,
      },
    );
    expect(site.status, JSON.stringify(site.payload)).toBe(200);
    const siteId = site.payload.data!.id;
    const clock = await context.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const present = clock.payload?.data?.nowMs;
    if (present === undefined) throw new Error("Missing local Worker clock");
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES (" +
          sqlText(siteId) +
          ");",
        ...["CA", "DE", "US"].map((country) => {
          const id = sqlText(slug + "-" + country);
          return (
            "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,country) " +
            `SELECT site_pk,site_id,${id},${id},${id},'/',${present - 60_000},${present - 60_000},'complete','fixture.test',${sqlText(country)}` +
            " FROM site_identities WHERE site_id=" +
            sqlText(siteId) +
            ";"
          );
        }),
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    // "Copied" sets one value beside each row, but is given three countries.
    // Only reading the data can tell, so the card saves.
    const makeCard = (id: string, datasetId: string, fieldId: string) => ({
      id,
      title: id,
      queries: [
        {
          kind: "explore",
          id: "Countries",
          source: { type: "site", siteId },
          context: {
            filterMode: "inherit",
            range: { preset: "custom", from: present - 600_000, to: present },
          },
          definition: {
            source: "visit",
            dimensions: [
              { id: "country", field: { kind: "visit", field: "country" } },
            ],
            measures: [{ id: "views", operation: "metric", metric: "views" }],
          },
        },
      ],
      transforms: [
        {
          kind: "group",
          id: "Counted",
          inputs: ["Countries"],
          params: { keys: [], measures: [{ as: "n", operator: "countRows" }] },
        },
        {
          kind: "align",
          id: "Copied",
          inputs: ["Counted", "Countries"],
          params: {
            mode: "inner",
            keys: [],
            matchAbsent: "never",
            broadcast: "right",
            rightFields: [{ fieldId: "views", as: "all" }],
          },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId, fieldId }] },
      },
    });
    await signIn(page, username, password);
    const created = await apiRequest<{ dashboard: { id: string } }>(
      page,
      "POST",
      "/api/private/dashboards",
      {
        teamId: team.id,
        name: "Golden 6",
        visibility: "private",
        config: {
          version: 2,
          defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
          layout: {
            baseColumns: 6,
            items: [
              { cardId: "kept", size: "fat" },
              { cardId: "lost", size: "fat" },
            ],
          },
          cards: [
            makeCard("kept", "Counted", "n"),
            makeCard("lost", "Copied", "all"),
          ],
        },
      },
    );
    expect(created.status, JSON.stringify(created.payload)).toBe(201);
    const dashboardId = created.payload.dashboard!.id;
    const detailPath = "/api/private/dashboards/" + dashboardId;
    await page.goto(
      "/en/app/" +
        team.slug +
        "/dashboards/" +
        encodeURIComponent(dashboardId) +
        "?range=7d&comparison=off",
      { waitUntil: "domcontentloaded" },
    );

    const cardOf = (id: string) => page.locator('[data-card-id="' + id + '"]');
    const metricOf = (id: string) =>
      cardOf(id).locator("[data-canvas-scalar-display]");
    const readCard = async (cardId: string) => {
      const result = await apiRequest<{
        data: {
          datasets: { id: string }[];
          transformIssues: { issue: { code: string } }[];
        };
      }>(
        page,
        "GET",
        detailPath + "?configVersion=2&view=data&cardId=" + cardId,
      );
      expect(result.status).toBe(200);
      return result.payload.data!;
    };

    // The failed card shows no number, least of all a zero.
    await expect(metricOf("kept")).toHaveText("3");
    await expect(cardOf("lost")).toContainText(
      "Data is temporarily unavailable",
    );
    await expect(metricOf("lost")).toHaveCount(0);
    const lost = await readCard("lost");
    expect(lost.transformIssues.map(({ issue }) => issue.code)).toEqual([
      "non_unique_key",
    ]);
    expect(lost.datasets.map(({ id }) => id)).toEqual(["Countries", "Counted"]);

    // The editor runs every step: it names the failed one beside the result
    // that does not depend on it.
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    const previewed = dialog.locator(
      "[data-card-editor-preview] [data-canvas-scalar-display]",
    );
    const problem = dialog
      .getByRole("alert")
      .filter({ hasText: "A dimension has repeated values" });
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await cardOf("kept").locator('section[data-slot="card"]').dblclick();
    await expect(previewed).toHaveText("3");
    await expect(problem).toContainText("Transform 2");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();

    // Showing the independent result instead repairs the other card.
    await cardOf("lost").locator('section[data-slot="card"]').dblclick();
    await expect(problem).toContainText("Transform 2");
    await expect(previewed).toHaveCount(0);
    await dialog
      .locator('[data-editor-section="mapping"]')
      .getByRole("combobox", { name: "Value", exact: true })
      .click();
    await page.getByRole("option", { name: /Step 1/ }).click();
    await expect(previewed).toHaveText("3");
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toBeHidden();
    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === detailPath,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await patch).status()).toBe(200);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(metricOf("kept")).toHaveText("3");
    await expect(metricOf("lost")).toHaveText("3");
    // The failed step is still saved, but a view no longer needs it.
    expect((await readCard("lost")).transformIssues).toEqual([]);
  });

  test("DAG DST Visit hourly preview: repeated local hour and exclusive bound", async ({
    baseURL,
    browser,
    page,
  }) => {
    await savedCanvasScenario({ baseURL, browser, page }, "dst");
  });

  async function savedCanvasScenario(
    {
      baseURL,
      browser,
      page,
    }: { baseURL: string | undefined; browser: Browser; page: Page },
    scenario: "fixed-views" | "portable-cast" | "dst",
  ) {
    test.setTimeout(180_000);
    const portableCast = scenario === "portable-cast";
    const dst = scenario === "dst";
    const fixedViews = !dst;
    const slug = portableCast
      ? "a5-portable-cast"
      : dst
        ? "a1-dst"
        : "a1-fixed-views";
    const dashboardId = portableCast
      ? "34567890-1234-4234-8234-123456789ac1"
      : dst
        ? "34567890-1234-4234-8234-123456789ab7"
        : "34567890-1234-4234-8234-123456789ab4";
    const dashboardName = dst ? "A1 visits" : "A1 saved fixed Views";
    const cardTitle = dst
      ? "A1 real visit count"
      : "Fixed views across nine sites";
    const cardId = "scoped-visit-count";
    const teamPath = "/en/app/" + slug + "-team";
    const detailPath = "/api/private/dashboards/" + dashboardId;
    const password = "a1-canvas-browser-test-password";
    const teamOwner = slug + "-team-owner";
    const dashboardOwner = slug + "-dashboard-owner";

    await signIn(page, "admin", context.adminPassword);
    const createUser = async (username: string, teamSlug: string) => {
      const created = await apiRequest<User & { team: Team }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: username + "@example.test",
          name: username,
          password,
          systemRole: "user",
          teamName: teamSlug,
          teamSlug,
          username,
        },
      );
      expect(created.status, JSON.stringify(created.payload)).toBe(200);
      expect(created.payload.data).toMatchObject({
        username,
        systemRole: "user",
      });
      return created.payload.data!;
    };
    const { team } = await createUser(teamOwner, slug + "-team");
    const { id: ownerId } = await createUser(
      dashboardOwner,
      slug + "-owner-workspace",
    );
    const createSite = async (suffix: string) => {
      const result = await apiRequest<{ id: string; name: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: team.id,
          name: "A1 Source " + suffix,
          domain: slug + "-" + suffix.toLowerCase() + ".example.test",
          publicEnabled: false,
        },
      );
      expect(result.status, JSON.stringify(result.payload)).toBe(200);
      return result.payload.data!;
    };
    const a = await createSite("A");
    const b = await createSite("B");
    const c = await createSite("C");
    const fixedSites = [a.id, b.id];
    if (fixedViews)
      for (const suffix of ["D", "E", "F", "G", "H", "I", "J"])
        fixedSites.push((await createSite(suffix)).id);

    const hour = 3_600_000;
    const fixedStart =
      Math.floor((Date.now() - 10 * hour) / hour) * hour + 15 * 60_000;
    const fixedEnd = fixedStart + 2 * hour;
    const foldStart = Date.parse("2026-11-01T05:00:00Z");
    const secondFold = Date.parse("2026-11-01T06:00:00Z");
    const foldEnd = Date.parse("2026-11-01T07:00:00Z");
    const halfHour = 30 * 60_000;

    // Seed only the initial dashboard and facts in this isolated Worker.
    // Edits, sign-ins and membership changes use product paths.
    const config = {
      version: 2,
      defaults: {
        range: { preset: "7d" },
      },
      layout: {
        baseColumns: 6,
        items: [{ cardId, size: "cube" }],
      },
      cards: [
        {
          id: cardId,
          title: cardTitle,
          queries: [
            fixedViews
              ? {
                  kind: "fixed",
                  id: "visit-count",
                  source: { type: "sites", siteIds: [...fixedSites].sort() },
                  definitionId: "traffic.views",
                  shape: "scalar",
                  context: {
                    filterMode: "inherit",
                    range: { preset: "custom", from: fixedStart, to: fixedEnd },
                  },
                }
              : {
                  kind: "explore",
                  id: "visit-count",
                  source: { type: "site", siteId: a.id },
                  context: { filterMode: "inherit" },
                  definition: {
                    source: "visit",
                    measures: [
                      { id: "views", operation: "metric", metric: "views" },
                    ],
                  },
                },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: {
              value: [
                {
                  datasetId: "visit-count",
                  fieldId: fixedViews ? "value" : "views",
                },
              ],
            },
          },
        },
      ],
    };
    const visitAt = (
      siteId: string,
      id: string,
      time: number,
      visitorId = id,
      pathname = "/a1-fixture",
    ) => {
      // Existing cases share the setup but may also run in the same suite.
      const identity = sqlText(slug + "-" + id);
      return (
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) " +
        "SELECT site_pk,site_id," +
        [
          identity,
          identity,
          sqlText(visitorId),
          sqlText(pathname),
          time,
          time,
          "'complete'",
          "'a1-fixture.example.test'",
        ].join(",") +
        " FROM site_identities WHERE site_id=" +
        sqlText(siteId) +
        ";"
      );
    };
    const seed = await context.e2eControlRequest(page, "POST", "d1/execute", {
      sql: [
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES " +
          (fixedViews ? [...fixedSites, c.id] : [a.id, b.id, c.id])
            .map((id) => "(" + sqlText(id) + ")")
            .join(",") +
          ";",
        ...(fixedViews
          ? [
              ...fixedSites.map((siteId, index) =>
                visitAt(
                  siteId,
                  "selected-" + index,
                  fixedStart + 1000 * index,
                  "shared-id",
                ),
              ),
              visitAt(a.id, "before", fixedStart - 1),
              visitAt(b.id, "exclusive-end", fixedEnd),
              visitAt(c.id, "not-granted", fixedStart + 1000),
            ]
          : []),
        ...(dst
          ? [
              visitAt(a.id, "first-local-0130", foldStart + halfHour),
              visitAt(b.id, "second-local-0130", secondFold + halfHour),
              visitAt(a.id, "before", foldStart - 1),
              visitAt(b.id, "exclusive-end", foldEnd),
              visitAt(c.id, "not-authorized", secondFold + halfHour),
            ]
          : []),
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(" +
          [
            sqlText(dashboardId),
            sqlText(ownerId),
            sqlText(team.id),
            "'private'",
            sqlText(dashboardName),
            sqlText(JSON.stringify(config)),
            config.version,
            1,
          ].join(",") +
          ");",
      ].join("\n"),
    });
    expect(seed.status, JSON.stringify(seed.payload)).toBe(200);

    const teamOwnerContext = await browser.newContext({ baseURL });
    try {
      const managing = await teamOwnerContext.newPage();
      await signIn(managing, "admin", context.adminPassword);
      const setMemberSites = async (siteIds: string[]) => {
        const result = await apiRequest<Member>(
          managing,
          "POST",
          "/api/private/admin/members",
          {
            teamId: team.id,
            identifier: dashboardOwner,
            role: "member",
            siteIds,
          },
        );
        expect(result.status, JSON.stringify(result.payload)).toBe(200);
        expect(result.payload.data).toMatchObject({
          userId: ownerId,
          role: "member",
          siteIds,
        });
      };
      await setMemberSites(fixedViews ? fixedSites : [a.id, b.id]);
      await signIn(page, dashboardOwner, password);
      await page.goto(teamPath, { waitUntil: "domcontentloaded" });

      if (fixedViews) {
        const detail = detailPath + "?configVersion=2";
        const readSaved = () =>
          apiRequest<{ dashboard: unknown }>(page, "GET", detail);
        const before = await readSaved();
        expect(before.status).toBe(200);
        expect(before.payload.dashboard).toMatchObject({
          configVersion: 2,
          storedConfigVersion: 2,
          revision: 1,
          config: {
            version: 2,
            cards: [{ id: cardId, queries: config.cards[0]!.queries }],
          },
        });
        const requestMethods: string[] = [];
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === detailPath)
            requestMethods.push(request.method());
        });
        // The legacy V2 page can consume a real SSR deferred read on hard
        // refresh. Verify the rendered page, then independently inspect the
        // same authenticated Worker adapter without assuming one UI transport.
        async function verifyData() {
          const response = await apiRequest<{ data: unknown }>(
            page,
            "GET",
            detail + "&view=data&cardId=" + cardId,
          );
          expect(response.status).toBe(200);
          expect(response.payload.data).toMatchObject({
            cardId,
            queriesExecuted: 1,
            queryLimit: 8,
            status: "ok",
            referenceDatasets: [],
            datasets: [
              {
                columns: [{ id: "value", unit: "count" }],
                rows: [{ values: { value: { kind: "value", value: 9 } } }],
                totals: { value: { kind: "value", value: 9 } },
                metadata: {
                  factSource: "fixed",
                  precision: "exact",
                  completeness: "complete",
                  window: { fromMs: fixedStart, toMs: fixedEnd },
                  provider: {
                    sources: fixedSites.map(() => ({ source: "raw" })),
                  },
                },
              },
            ],
          });
        }
        const link = page.getByRole("link", {
          name: dashboardName,
          exact: true,
        });
        await link.click();
        const metric = page.locator("[data-canvas-scalar-display]");
        await expect(
          page.getByRole("heading", { name: cardTitle, exact: true }),
        ).toBeVisible();
        await expect(metric).toHaveText("9");
        await verifyData();
        if (portableCast) {
          await verifyPortableExactCast(page, detailPath, cardId);
          return;
        }
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(metric).toHaveText("9");
        await verifyData();
        const after = await readSaved();
        expect(after.status).toBe(200);
        expect(after.payload.dashboard).toEqual(before.payload.dashboard);
        expect(requestMethods.every((method) => method === "GET")).toBe(true);
        return;
      }

      // Read the scoped Visit draft through the real preview endpoint in
      // Chromium. No saved change, default timezone mutation, or mock result.
      const timeZone = "America/New_York";
      const localTimes = await page.evaluate(
        ({ stamps, timeZone }) => {
          const f = new Intl.DateTimeFormat("en-GB", {
            timeZone,
            hour: "2-digit",
            minute: "2-digit",
            timeZoneName: "shortOffset",
          });
          return stamps.map((stamp) => f.format(stamp));
        },
        {
          stamps: [foldStart + halfHour, secondFold + halfHour, foldEnd],
          timeZone,
        },
      );
      expect(localTimes).toEqual(["01:30 GMT-4", "01:30 GMT-5", "02:00 GMT-5"]);

      const detail = detailPath + "?configVersion=2";
      const readStored = () =>
        apiRequest<{ dashboard: unknown }>(page, "GET", detail);
      const before = await readStored();
      expect(before.status).toBe(200);
      expect(before.payload.dashboard).toMatchObject({
        configVersion: 2,
        storedConfigVersion: 2,
        revision: 1,
      });
      const readDraft = (start: number) =>
        apiRequest(page, "POST", detail + "&view=data&cardId=" + cardId, {
          timeRange: {
            kind: "absolute",
            from: new Date(start).toISOString(),
            to: new Date(foldEnd).toISOString(),
            timeZone,
          },
          config: {
            version: 2,
            defaults: {},
            layout: {
              baseColumns: 6,
              items: [{ cardId, size: "fat" }],
            },
            cards: [
              {
                id: cardId,
                title: "Visits by hour",
                queries: [
                  {
                    kind: "explore",
                    id: "hourly",
                    source: { type: "team", teamId: team.id },
                    context: { filterMode: "inherit", comparison: "never" },
                    definition: {
                      source: "visit",
                      dimensions: [
                        {
                          id: "at",
                          field: { kind: "visit", field: "visitedAt" },
                        },
                      ],
                      interval: "hour",
                      measures: [
                        { id: "views", operation: "metric", metric: "views" },
                      ],
                      sort: { id: "at", direction: "asc" },
                    },
                  },
                ],
                transforms: [],
                visualization: {
                  mode: "preset",
                  presetId: "table",
                  presetVersion: 1,
                  bindings: {
                    dimensions: [{ datasetId: "hourly", fieldId: "at" }],
                    measures: [{ datasetId: "hourly", fieldId: "views" }],
                  },
                },
              },
            ],
          },
        });
      const check = async (start: number, buckets: number[]) => {
        const result = await readDraft(start);
        expect(result.status, JSON.stringify(result.payload)).toBe(200);
        expect(result.payload.data).toMatchObject({
          status: "ok",
          queriesExecuted: 1,
          referenceDatasets: [],
          datasets: [
            {
              id: "hourly",
              metadata: {
                factSource: "visit",
                grain: "hour",
                precision: "exact",
                provenance: "raw",
                completeness: "complete",
                window: { fromMs: start, toMs: foldEnd, timeZone },
              },
              rows: buckets.map((value) => ({
                key: [{ kind: "value", value }],
                values: {
                  at: { kind: "value", value },
                  views: { kind: "value", value: 1 },
                },
              })),
            },
          ],
        });
      };
      await check(foldStart, [foldStart, secondFold]);
      await check(secondFold + 15 * 60_000, [secondFold]);
      const after = await readStored();
      expect(after.status).toBe(200);
      // HTTP request IDs and response timestamps are not persisted fields.
      expect(after.payload.dashboard).toEqual(before.payload.dashboard);
    } finally {
      await teamOwnerContext.close();
    }
  }
}

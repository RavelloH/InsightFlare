import { createHash, randomBytes } from "node:crypto";

import type { InsightFlareClient } from "@insightflare/sdk-browser/client";
import {
  expect,
  type Locator,
  type Page,
  type Request,
  request as playwrightRequest,
  test,
} from "@playwright/test";

import type { DashboardConfigV2 } from "../../src/lib/custom-dashboards/contract/config-v2";
import type { CustomAnalysisDetail } from "../../src/lib/custom-dashboards/contract/custom-analysis";
import type { CanvasCardRead } from "../../src/lib/custom-dashboards/server/card-data";
import { apiRequest, apiV1Request } from "../support/api";
import { signIn } from "../support/browser";
import { expectCardText } from "../support/dashboard-card";
import type { E2eContext } from "../support/flow-context";
import {
  createSites,
  openFixture,
  reportedEvents,
  savePlugins,
  withRealTime,
} from "../support/plugin-site";

type CardBatch = {
  cards: { cardId: string; data?: Pick<CanvasCardRead, "datasets"> }[];
};

// The local Vite Worker accepts the same forwarded scheme it receives
// behind TLS ingress. Other fixture requests continue to use loopback HTTP.
const oauthIngress = { "x-forwarded-proto": "https" };

async function configureFixtureIssuer(
  page: Page,
  baseURL: string,
  password: string,
) {
  const origin = "https://" + new URL(baseURL).host;
  await signIn(page, "admin", password);
  const settings = await page.request.get("/oauth/instance", {
    headers: oauthIngress,
  });
  expect(settings.status()).toBe(200);
  const current = (await settings.json()) as {
    candidate: string;
    publicOrigin: string | null;
    epoch: string | null;
  };
  expect(current.candidate).toBe(origin);
  if (current.publicOrigin === origin) return;
  expect(current.publicOrigin).toBeNull();
  const update = await page.request.post("/oauth/instance", {
    headers: { ...oauthIngress, origin, "x-insightflare-action": "instance" },
    data: {
      action: "origin",
      publicOrigin: origin,
      previous: current.epoch,
      confirm: true,
    },
  });
  expect(update.status()).toBe(200);
}

async function authorizeFixtureMcp(page: Page, siteId: string) {
  const origin = "https://" + new URL(page.url()).host;
  const redirectUri = "https://client.example.org/callback";
  const scope =
    "analytics:read analytics_detail:read event_schema:read analysis:read analysis:write";
  const registration = await page.request.post("/oauth/register", {
    headers: oauthIngress,
    data: {
      client_name: "Custom Analysis browser handoff fixture",
      application_type: "web",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      scope,
    },
  });
  expect(registration.status()).toBe(201);
  const { client_id: clientId } = (await registration.json()) as {
    client_id: string;
  };
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const authorization = await page.request.get(
    "/authorize?" +
      new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        scope,
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      }),
    { headers: oauthIngress, maxRedirects: 0 },
  );
  expect(authorization.status()).toBe(303);
  const consentUrl = new URL(authorization.headers().location!, origin);
  expect(consentUrl.pathname).toMatch(/\/authorize$/u);
  const handle = consentUrl.searchParams.get("handle");
  expect(handle).toBeTruthy();
  const approval = await page.request.post("/oauth/consent", {
    headers: { ...oauthIngress, origin },
    data: {
      handle,
      decision: "approve",
      selection: { access: { mode: "sites", ids: [siteId] }, scope },
    },
  });
  expect(approval.status()).toBe(200);
  const { redirect } = (await approval.json()) as { redirect: string };
  const returned = new URL(redirect);
  expect(returned.origin + returned.pathname).toBe(redirectUri);
  expect(returned.searchParams.get("state")).toBe(state);
  const code = returned.searchParams.get("code");
  expect(code).toBeTruthy();
  const exchange = await page.request.post("/oauth/token", {
    headers: oauthIngress,
    form: {
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code: code!,
      code_verifier: verifier,
    },
  });
  expect(exchange.status()).toBe(200);
  const tokens = (await exchange.json()) as {
    access_token: string;
    scope: string;
  };
  expect(tokens.scope).toBe("insightflare:access");
  return tokens.access_token;
}

async function fixtureMcp(
  page: Page,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const client = await playwrightRequest.newContext({
    baseURL: new URL(page.url()).origin,
    extraHTTPHeaders: {
      ...oauthIngress,
      authorization: "Bearer " + token,
      accept: "application/json, text/event-stream",
    },
  });
  let body: string;
  try {
    const reply = await client.post("/mcp", {
      data: {
        jsonrpc: "2.0",
        id: 19,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    expect(reply.status(), name).toBe(200);
    body = await reply.text();
  } finally {
    await client.dispose();
  }
  const json = body.trimStart().startsWith("{")
    ? body
    : body
        .split(/\r?\n/u)
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
  if (!json) throw new Error("Missing fixture MCP response");
  const rpc = JSON.parse(json) as {
    id: number;
    error?: unknown;
    result?: { isError?: boolean; content?: { text?: string }[] };
  };
  expect(rpc.id).toBe(19);
  expect(rpc.error).toBeUndefined();
  if (!rpc.result) throw new Error("Missing fixture MCP tool result");
  return rpc.result;
}

async function verifyAnalysisHandoff(
  page: Page,
  {
    teamId,
    siteId,
    otherSiteId,
    site,
    eventName,
  }: {
    teamId: string;
    siteId: string;
    otherSiteId: string;
    site: string;
    eventName: string;
  },
  savedNames: () => Promise<string[]>,
) {
  const issued = await apiRequest<{
    secret: string;
    key: { siteIds: string[] };
  }>(page, "POST", "/api/private/admin/api-keys", {
    name: "Custom Analysis browser REST read fixture",
    teamId,
    siteIds: [siteId],
    expiresInDays: 30,
    scopes: ["analytics:read", "analysis:read"],
  });
  expect(issued.status).toBe(200);
  const credential = issued.payload.data!;
  expect(credential.key.siteIds).toEqual([siteId]);
  const token = await authorizeFixtureMcp(page, siteId);
  const mcp = async <T>(name: string, args: Record<string, unknown>) => {
    const result = await fixtureMcp(page, token, name, args);
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content![0]!.text!) as T;
  };
  const subject = { type: "site", id: siteId };
  const before = await savedNames();
  expect(
    await mcp("discover", {
      type: "resource",
      resourceType: "analysis_preset",
      subject,
    }),
  ).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ id: "event-overview" }),
    ]),
  });

  const now = Date.now();
  const timeRange = {
    kind: "absolute",
    from: new Date(now - 600_000).toISOString(),
    to: new Date(now + 60_000).toISOString(),
    timeZone: "UTC",
  };
  const name = "MCP to Web analysis";
  const cardId = "activity-1";
  const selection = { timeRange, cardIds: [cardId] };
  const resource = { type: "custom_analysis", subject };
  const eventKey = "custom:" + eventName;
  const template = await mcp<{ executed: boolean; data: CardBatch }>(
    "save_resource",
    {
      ...resource,
      action: "create",
      data: {
        name,
        prepare: {
          kind: "preset",
          preset: "event-overview",
          eventKeys: [eventKey],
        },
        preview: selection,
      },
    },
  );
  expect(template.executed).toBe(false);
  expect(await savedNames()).toEqual(before);
  const prepare = {
    kind: "events",
    eventKeys: [eventKey],
    timeRange,
  };
  const draft = await mcp<{
    executed: boolean;
    config: DashboardConfigV2;
    data: CardBatch;
    catalog: {
      eventKey: string;
      status: string;
      fields: number;
      truncated: boolean;
    }[];
  }>("save_resource", {
    ...resource,
    action: "create",
    data: { name, prepare, preview: selection },
  });
  expect(draft.executed).toBe(false);
  expect(draft.catalog).toEqual([
    { eventKey, status: "available", fields: 4, truncated: false },
  ]);
  const expected = [{ values: { events: { value: 3 } } }];
  expect(draft.data.cards[0]?.data?.datasets[0]?.rows).toMatchObject(expected);
  expect(await savedNames()).toEqual(before);

  const { data: saved } = await mcp<{ data: CustomAnalysisDetail }>(
    "save_resource",
    {
      ...resource,
      action: "create",
      dryRun: false,
      idempotencyKey: "custom-analysis-browser-handoff",
      data: { name, config: draft.config },
    },
  );
  const access = { ...resource, id: saved.id };
  expect(
    (
      await fixtureMcp(page, token, "get_resource", {
        ...access,
        subject: { type: "site", id: otherSiteId },
      })
    ).isError,
  ).toBe(true);

  await page.goto(site + "/events/analysis/" + saved.id, {
    waitUntil: "domcontentloaded",
  });
  const cards = page.locator("[data-card-id]");
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expectCardText(page, cardId, "3");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page
    .getByRole("button", { name: "Add card", exact: true })
    .first()
    .click();
  const editor = page.getByRole("dialog", { name: "Add card", exact: true });
  await editor.getByRole("button", { name: "Start from a preset" }).click();
  const gallery = page.getByRole("dialog", { name: "Card presets" });
  await gallery.getByRole("button", { name: "Common session paths" }).click();
  await gallery.getByRole("button", { name: "Use preset" }).click();
  await editor.getByRole("button", { name: "Add card", exact: true }).click();
  const webSave = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname ===
        "/api/private/custom-analyses/" + saved.id,
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const reply = await webSave;
  expect(reply.status()).toBe(200);
  const { data: updated } = (await reply.json()) as {
    data: CustomAnalysisDetail;
  };
  expect(updated.version).not.toBe(saved.version);
  expect(updated.config.cards).toHaveLength(saved.config.cards.length + 1);
  const paths = updated.config.cards.find((card) =>
    card.queries.some(
      (query) =>
        query.kind === "fixed" && query.definitionId === "path.sessions",
    ),
  )!;
  expect(paths.queries[0]).toMatchObject({
    domain: { kind: "path" },
    source: { type: "site", siteId },
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(cards).toHaveCount(updated.config.cards.length);
  const pathCard = page.locator('[data-card-id="' + paths.id + '"]');
  await expectCardText(page, paths.id, "1");

  const path = "/api/v1/projects/" + siteId + "/custom-analyses/" + saved.id;
  const definition = await apiV1Request<CustomAnalysisDetail>(
    page,
    "GET",
    path,
    credential.secret,
  );
  expect(definition.status).toBe(200);
  expect(definition.payload.data?.config).toEqual(updated.config);
  const rest = await apiV1Request<CardBatch>(
    page,
    "POST",
    path + "/data",
    credential.secret,
    { ...selection, cardIds: [cardId, paths.id] },
  );
  expect(rest.status).toBe(200);
  const observed = await mcp<{
    definition: CustomAnalysisDetail;
    data: CardBatch;
  }>("get_resource", { ...access, view: "both", timeRange, cardId });
  expect(observed.definition.config).toEqual(updated.config);
  expect(observed.definition.version).toBe(updated.version);
  const rows = rest.payload.data?.cards[0]?.data?.datasets[0]?.rows;
  expect(rows).toMatchObject(expected);
  expect(observed.data.cards[0]?.data?.datasets[0]?.rows).toEqual(rows);
  const pathRows = rest.payload.data?.cards.find(
    ({ cardId }) => cardId === paths.id,
  )?.data?.datasets[0]?.rows;
  expect(pathRows).toMatchObject([{ values: { value: { value: 1 } } }]);
  const pathReceipt = await mcp<{ data: CardBatch }>("get_resource", {
    ...access,
    view: "data",
    timeRange,
    cardId: paths.id,
  });
  expect(pathReceipt.data.cards[0]?.data?.datasets[0]?.rows).toEqual(pathRows);

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await pathCard.getByRole("button", { name: "More actions" }).click();
  await page
    .getByRole("menuitem", { name: "Copy to another dashboard" })
    .click();
  const target = page.getByRole("dialog", { name: "Add card to dashboard" });
  await target.getByRole("radio", { name: "New personal dashboard" }).click();
  const dashboardSave = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/private/dashboards",
  );
  await target.getByRole("button", { name: "Add card" }).click();
  const dashboardResponse = await dashboardSave;
  expect(dashboardResponse.status()).toBe(201);
  const { dashboard } = (await dashboardResponse.json()) as {
    dashboard: { config: DashboardConfigV2 };
  };
  const copied = dashboard.config.cards[0]!;
  expect(copied.id).not.toBe(paths.id);
  expect(copied.queries[0]).toMatchObject({
    definitionId: "path.sessions",
    domain: { kind: "path" },
    source: { type: "site", siteId },
  });
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/en\/app\/dashboards\//u);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expectCardText(page, copied.id, "1");

  expect(await mcp("delete_resource", access)).toMatchObject({
    executed: false,
    version: updated.version,
  });
  expect(
    await mcp("delete_resource", {
      ...access,
      confirmId: saved.id,
      expectedVersion: updated.version,
    }),
  ).toMatchObject({ executed: true, data: { id: saved.id } });
  expect(await savedNames()).toEqual(before);
  await expect(
    page.locator('[data-card-id="' + copied.id + '"]'),
  ).toBeVisible();
}

const MEDIAN = "Median amount, only plan = monthly";
const PAID = "Share of all records with paid = 1 by coupon";
const PER_PLAN = "Total amount, one per plan (highest)";
const NOW_BY_PLAN = "Latest coupon by plan";
const PER_CHECKOUT = "analysis_signup · Records ÷ Records";

const TOTAL = "Total amount, only paid = 1";

/** Answers what the page cannot know, and sees the figures follow. */
async function confirmCheckoutFigures(page: Page, planned: Locator) {
  // Counts hold whatever the fields mean, and are read before any answer.
  const title = (name: string) =>
    planned.getByRole("heading", { name, exact: true });
  await expect(title("Records")).toBeVisible();
  await expect(planned.getByText("3", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/left to confirm/)).toBeVisible();
  await expect(planned.getByText(/^Total amount/)).toHaveCount(0);

  const say = (question: RegExp, answer: string) =>
    page
      .getByRole("radiogroup", { name: question })
      .getByRole("radio", { name: answer, exact: true })
      .click();
  await say(/^What does amount hold\?/, "An amount that each record adds");
  await say(/^In which unit is amount recorded\?/, "All in one unit");
  await page
    .getByRole("group", { name: "Which values of paid count as reached?" })
    .getByRole("checkbox", { name: /^1\b/ })
    .click();
  await expect(page.getByText(/left to confirm/)).toBeHidden();
  // An answer can be taken up again once the next one was given.
  await page
    .getByRole("button", { name: /^Change the answer: What does amount hold/ })
    .click();
  // What is skipped is left out, and holds nothing up.
  await say(/^What does amount hold\?/, "Not sure, leave it out");
  await expect(page.getByText(/left to confirm/)).toBeHidden();
  await expect(planned.getByText(/^Total amount/)).toHaveCount(0);
  await say(/^What does amount hold\?/, "An amount that each record adds");
  await expect(title(TOTAL)).toBeVisible();
  await expect(planned.getByText("40", { exact: true }).first()).toBeVisible();
  // The questions and figures fit a phone as well.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    )
    .toBeLessThanOrEqual(1);
  await page.setViewportSize(size);
}

/** Writes out one figure, its parts from top to bottom. */
async function addMetric(
  page: Page,
  parts: (metric: {
    dialog: Locator;
    choose: (name: string, option: string, index?: number) => Promise<void>;
    pick: (name: string, option: string, index?: number) => Promise<void>;
  }) => Promise<void>,
  title: string,
) {
  await page.getByRole("button", { name: "Add a metric", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a metric" });
  await expect(dialog).toBeVisible();
  // A list that fades out takes the focus back at its end, which closes one
  // that was opened meanwhile. By then it has no role any more, so that only
  // its element tells whether it is gone.
  const listGone = () =>
    expect(
      page
        .locator("[data-radix-popper-content-wrapper]")
        .filter({ has: page.locator('[role="dialog"], [role="listbox"]') }),
    ).toHaveCount(0);
  await parts({
    dialog,
    choose: async (name, option, index = 0) => {
      await dialog
        .getByRole("combobox", { name, exact: true })
        .nth(index)
        .click();
      await page.getByRole("option", { name: option, exact: true }).click();
      await listGone();
    },
    pick: async (name, option, index = 0) => {
      await dialog
        .getByRole("button", { name: new RegExp(`^${name}: `, "u") })
        .nth(index)
        .click();
      await page.getByRole("button", { name: option, exact: true }).click();
      await listGone();
    },
  });
  // The card above it has a status of its own while it is read.
  const said = dialog.getByRole("status").last();
  await expect(said).toHaveText(title);
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(said).toHaveText(title);
  await expect
    .poll(() =>
      dialog.evaluate((element) =>
        Math.max(
          document.documentElement.scrollWidth - window.innerWidth,
          element.scrollWidth - element.clientWidth,
        ),
      ),
    )
    .toBeLessThanOrEqual(1);
  await page.setViewportSize(size);
  await dialog.getByRole("button", { name: "Add card", exact: true }).click();
  await expect(dialog).toBeHidden();
}

export function registerCustomAnalysisScenario(context: E2eContext) {
  test("Project analysis opens from Events and persists shared Canvas cards", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const owner = "custom-analysis-owner";
    const {
      siteIds: [siteId, otherSiteId],
    } = await createSites(context, page, owner, [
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
    await expect(tab).toBeEnabled();
    await tab.press("Enter");
    await page.getByRole("link", { name: "New analysis", exact: true }).click();

    const heading = "Launch analysis";
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(heading);
    // Without an event chosen, only a blank canvas has something to open.
    const openBlank = page.getByRole("button", {
      name: "Open draft",
      exact: true,
    });
    await expect(openBlank).toBeDisabled();
    await page.getByRole("radio", { name: /^Blank canvas\b/ }).click();
    await openBlank.click();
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
    test.setTimeout(240_000);
    if (!baseURL) throw new Error("Missing local E2E Worker URL");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw new Error("Project analysis fixture requires a local Worker");

    await configureFixtureIssuer(page, baseURL, context.adminPassword);
    await withRealTime(context, page, async (syncClock) => {
      const owner = "analysis-creation-owner";
      const slug = "analysis-creation-primary";
      const {
        teamId,
        siteIds: [siteId, otherSiteId],
      } = await createSites(context, page, owner, [slug, "analysis-isolated"]);
      if (!siteId || !otherSiteId) throw new Error("Missing fixture projects");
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
            sdk.track(checkout, {
              plan: "monthly",
              amount: 10,
              paid: "1",
              coupon: "spring",
            });
            // No coupon: the record still has its place among the others.
            sdk.track(checkout, { plan: "yearly", amount: 50, paid: "0" });
            sdk.track(checkout, {
              plan: "monthly",
              amount: 30,
              paid: "1",
              coupon: "summer",
            });
            sdk.track(signup, { plan: "free" });
            sdk.track(signup, { plan: "pro" });
            sdk.track(unrelated, { plan: "team" });
          },
          { checkout, signup, unrelated },
        );
        await expect.poll(() => source.events.length).toBe(6);
        await expect
          .poll(() => reportedEvents(context, page, siteId))
          .toEqual({
            [checkout]: 3,
            [signup]: 2,
            [unrelated]: 1,
          });
        source.expectHealthy();
      } finally {
        await source.context.close();
      }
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
            name: "Generated checkout",
            events: [checkout],
            count: 3,
            figures: {
              [TOTAL]: "40",
              "Share of all records with paid = 1": "66.7%",
              "Records by coupon": "Not set",
              // All three have a median of 30.
              [MEDIAN]: "20",
              [PAID]: "summer",
              // The higher of two monthly amounts, and the yearly one.
              [PER_PLAN]: "80",
              // The later of the two monthly ones came with another coupon.
              [NOW_BY_PLAN]: "summer",
              // Two signups beside three checkouts.
              [PER_CHECKOUT]: "66.7%",
            },
          },
          {
            mode: "Business preset",
            preset: "Event overview",
            name: "Preset checkout",
            events: [checkout],
            count: 3,
          },
          {
            mode: "Business preset",
            preset: "Compare events",
            name: "Preset comparison",
            events: [checkout, signup],
            count: 5,
          },
        ]) {
          await test.step(sample.preset ?? sample.mode, async () => {
            await page.goto(site + "/events/analysis/new", {
              waitUntil: "domcontentloaded",
            });
            await page
              .getByRole("textbox", { name: "Name", exact: true })
              .fill(sample.name);
            await page
              .getByRole("radio", { name: new RegExp(`^${sample.mode}\\b`) })
              .click();
            if (sample.preset) {
              const preset = page.getByRole("radio", {
                name: new RegExp(`^${sample.preset}\\b`),
              });
              await preset.click();
              await expect(preset).toBeChecked();
            }
            const catalog = page.getByRole("group", {
              name: /^Choose events/,
            });
            const single = page.getByRole("button", { name: /^Event: / });
            // The one that is left for the other stays for a moment.
            const several = sample.events.length > 1;
            await expect(several ? single : catalog).toHaveCount(0);
            for (const eventName of sample.events) {
              if (!several) {
                await single.click();
                await page
                  .getByRole("button", { name: eventName, exact: true })
                  .click();
                await expect(single).toHaveAccessibleName(
                  `Event: ${eventName}`,
                );
                continue;
              }
              const event = catalog.getByRole("checkbox", {
                name: eventName,
                exact: true,
              });
              await event.click();
              await expect(event).toBeChecked();
            }
            const planned = page.getByRole("region", {
              name: "Cards to be created",
              exact: true,
            });
            const generated = sample.mode === "Generate from events";
            if (generated) {
              // A record is there to recognise the event by. All of them were
              // sent at once, so that any may be the latest.
              await expect(
                page.getByText(/^From the latest records of /),
              ).toBeVisible();
              await expect(
                page.getByText(/^"(monthly|yearly)"$/).first(),
              ).toBeVisible();
              await confirmCheckoutFigures(page, planned);
              await page
                .getByRole("button", { name: "Remember answers", exact: true })
                .click();
              await expect(
                page.getByText("These answers are remembered for this event."),
              ).toBeVisible();
              await addMetric(
                page,
                async ({ dialog, choose, pick }) => {
                  await choose("Work out", "Median");
                  await expect(dialog.getByRole("status").last()).toHaveText(
                    "Choose a field.",
                  );
                  await pick("Field", "amount");
                  await dialog
                    .getByRole("button", { name: "Add a condition" })
                    .click();
                  await pick("Field", "plan", 1);
                  await dialog
                    .getByRole("checkbox", { name: "monthly", exact: true })
                    .click();
                },
                MEDIAN,
              );
              await expect(
                planned.getByRole("heading", { name: MEDIAN, exact: true }),
              ).toBeVisible();
            }
            const activityTitle = generated ? "Records" : "Event activity";
            await expect(
              generated
                ? planned.getByRole("heading", {
                    name: activityTitle,
                    exact: true,
                  })
                : planned.getByText(activityTitle, { exact: true }),
            ).toBeVisible();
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
            if (generated) {
              await addMetric(
                page,
                async ({ dialog, choose, pick }) => {
                  await pick("Pick an event", checkout);
                  await choose("Work out", "Share of records");
                  await pick("Field", "paid");
                  await dialog
                    .getByRole("checkbox", { name: "1", exact: true })
                    .click();
                  await pick("Split by", "coupon");
                },
                PAID,
              );
              await addMetric(
                page,
                async ({ choose, pick }) => {
                  await pick("Pick an event", checkout);
                  await choose("Work out", "Total");
                  await pick("Field", "amount");
                  await pick("One value per", "plan");
                  await choose("Take", "Its highest value");
                },
                PER_PLAN,
              );
              await addMetric(
                page,
                async ({ choose, pick }) => {
                  await pick("Pick an event", checkout);
                  await choose("Work out", "Latest value of each");
                  await pick("Field", "coupon");
                  await pick("Split by", "plan");
                },
                NOW_BY_PLAN,
              );
              await addMetric(
                page,
                async ({ choose, pick }) => {
                  await pick("Pick an event", checkout);
                  await choose("Work out", "One figure divided by another");
                  await choose("Work out", "Number of records", 1);
                  await pick("Pick an event", signup, 1);
                  await choose("Unit", "Percent");
                },
                PER_CHECKOUT,
              );
            }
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
            const shown: Array<readonly [string, string]> = [];
            saved.push(sample.name);
            expect(data.config.cards.length).toBeGreaterThan(3);
            const activity = data.config.cards.find(
              (card) => card.title === activityTitle,
            );
            if (!activity) throw new Error("Missing the saved activity card");
            for (const [title, text] of Object.entries(sample.figures ?? {})) {
              const card = data.config.cards.find(
                (item) => item.title === title,
              );
              if (!card) throw new Error("Missing the saved card: " + title);
              shown.push([card.id, text]);
            }
            expect(activity).toMatchObject({
              visualization: {
                mode: "preset",
                presetId: generated ? "metric" : "metric-list",
              },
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
                      {
                        id: generated ? "value" : "events",
                        operation: "count",
                        entity: "event",
                      },
                    ]),
                  },
                },
              ],
            });
            await expect(page).toHaveURL(
              new RegExp("/events/analysis/" + data.id),
            );
            await page.reload({ waitUntil: "domcontentloaded" });
            // What was confirmed stays with the card that rests on it.
            if (generated)
              await expect(
                page
                  .locator("[data-card-id]")
                  .filter({ has: page.getByRole("heading", { name: TOTAL }) })
                  .getByRole("button", {
                    name: /amount is an amount that each record adds/,
                  })
                  .first(),
              ).toBeVisible();
            await expect(title).toBeVisible();
            await expect(cards).toHaveCount(data.config.cards.length);
            for (const [cardId, text] of [
              [activity.id, String(sample.count)] as const,
              ...shown,
            ])
              await expectCardText(page, cardId, text);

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
        await test.step("What was remembered is answered the next time, until it is forgotten", async () => {
          const start =
            site +
            "/events/analysis/new?event=" +
            encodeURIComponent("custom:" + checkout);
          const question = page.getByRole("radiogroup", {
            name: /^What does amount hold\?/,
          });
          await page.goto(start, { waitUntil: "domcontentloaded" });
          await expect(
            page
              .getByRole("region", { name: "Cards to be created", exact: true })
              .getByRole("heading", { name: TOTAL, exact: true }),
          ).toBeVisible();
          await expect(question).toHaveCount(0);
          await page
            .getByRole("button", { name: "Forget them", exact: true })
            .click();
          await expect(
            page.getByRole("button", { name: "Remember answers", exact: true }),
          ).toBeVisible();
          await page.goto(start, { waitUntil: "domcontentloaded" });
          await expect(question).toBeVisible();
        });
        await test.step("MCP and Web edit the same project analysis, then copy its card to a dashboard", () =>
          verifyAnalysisHandoff(
            page,
            { teamId, siteId, otherSiteId, site, eventName: checkout },
            savedNames,
          ));
      } finally {
        page.off("request", recordCreate);
      }
    });
  });
}

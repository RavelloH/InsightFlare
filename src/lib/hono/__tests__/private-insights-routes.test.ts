import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type * as SiteAccessModule from "@/lib/edge/auth/site-access";
import { resolvePrivateSiteForSession } from "@/lib/edge/auth/site-access";
import { startInsightTask } from "@/lib/edge/insights/start";
import { loadScheduleStates } from "@/lib/edge/scheduled-tasks/execution";
import { taskRunner } from "@/lib/edge/scheduled-tasks/task-runner";
import { privateInsightRoutes } from "@/lib/hono/routes/private/insights";
import type { AppEnv } from "@/lib/hono/types";
import type { InsightPage } from "@/lib/insights/api";

vi.mock("@/lib/edge/auth/site-access", async (importOriginal) => ({
  ...(await importOriginal<typeof SiteAccessModule>()),
  resolvePrivateSiteForSession: vi.fn(),
}));
vi.mock("@/lib/edge/scheduled-tasks/execution", () => ({
  loadScheduleStates: vi.fn(),
}));
vi.mock("@/lib/edge/scheduled-tasks/task-runner", () => ({
  taskRunner: vi.fn(),
}));

let db: DatabaseSync;
const start = vi.fn(async () => undefined);
const app = new Hono<AppEnv>();
app.use("*", async (c, next) => {
  c.set("session", {
    userId: "user-1",
    username: "owner",
    displayName: "Owner",
    systemRole: "user",
    exp: 9_999_999_999,
  });
  await next();
});
app.route("/insights", privateInsightRoutes);

beforeEach(() => {
  vi.clearAllMocks();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users (id, username, email)
      VALUES ('user-1', 'owner', 'owner@example.test');
    INSERT INTO teams (id, name, slug, owner_user_id)
      VALUES ('team-1', 'Team', 'team', 'user-1');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team-1', 'Site', 'example.com'),
      ('site-2', 'team-1', 'Other', 'other.example');
  `);
  access(true);
  vi.mocked(loadScheduleStates).mockResolvedValue([
    { taskKey: "site_insights", enabled: 1 },
  ] as Awaited<ReturnType<typeof loadScheduleStates>>);
  vi.mocked(taskRunner).mockReturnValue({ start } as never);
});
afterEach(() => db.close());

function access(canManage: boolean) {
  vi.mocked(resolvePrivateSiteForSession).mockResolvedValue({
    id: "site-1",
    name: "Site",
    domain: "example.com",
    canManage,
  });
}
async function send(path: string, method = "GET", body?: unknown) {
  const response = await app.fetch(
    new Request(`https://app.test/insights${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    }),
    { DB: createSqliteD1Database(db) } as never,
  );
  return { status: response.status, body: (await response.json()) as never };
}
const enable = (values: object = {}) =>
  send("/settings?siteId=site-1", "PUT", {
    enabled: true,
    timeZone: "Europe/Berlin",
    ...values,
  });

describe("insight settings", () => {
  it("are null until the site has data", async () => {
    expect(await send("?siteId=site-1")).toMatchObject({
      status: 200,
      body: { settings: null, items: [], goals: {}, next: null },
    });
  });

  it("choose a time and start with the past right away", async () => {
    const { status, body } = await enable();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      enabled: true,
      timeZone: "Europe/Berlin",
      pending: "history",
      lastDay: null,
      failed: false,
    });
    const { runSlot } = body as { runSlot: number };
    expect(runSlot).toBeGreaterThanOrEqual(4);
    expect(runSlot).toBeLessThanOrEqual(15);
    expect(start).toHaveBeenCalledWith({
      taskKey: "site_insights",
      trigger: "manual",
    });
    // The time stays when something else is changed.
    expect((await enable({ enabled: false })).body).toMatchObject({
      enabled: false,
      runSlot,
    });
    expect((await enable({ runSlot: 40 })).body).toMatchObject({
      runSlot: 40,
    });
  });

  it.each([
    { timeZone: "Mars/Base" },
    { timeZone: "" },
    { runSlot: 48 },
    { runSlot: 1.5 },
    { enabled: "yes" },
    { siteId: "site-2" },
  ])("reject %o", async (values) => {
    expect((await enable(values)).status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("keep their time zone and time when they are only switched", async () => {
    await enable({ runSlot: 9 });
    const other = { timeZone: "Asia/Tokyo", onlySwitch: true };
    for (const enabled of [false, true])
      expect((await enable({ ...other, enabled })).body).toMatchObject({
        enabled,
        timeZone: "Europe/Berlin",
        runSlot: 9,
      });
  });

  it("reject a body that is not JSON", async () => {
    expect((await send("/settings?siteId=site-1", "PUT")).status).toBe(400);
  });
});

describe("an analysis on request", () => {
  it("needs insights to be on", async () => {
    expect((await send("/run?siteId=site-1", "POST")).status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("is noted down and started", async () => {
    await enable();
    db.exec("UPDATE site_insight_settings SET pending = NULL, last_day = 9");
    start.mockClear();
    expect((await send("/run?siteId=site-1", "POST")).body).toMatchObject({
      pending: "run",
    });
    expect(start).toHaveBeenCalledOnce();
  });

  it("waits when the task is off or cannot be started", async () => {
    vi.mocked(loadScheduleStates).mockResolvedValue([
      { taskKey: "site_insights", enabled: 0 },
    ] as Awaited<ReturnType<typeof loadScheduleStates>>);
    await startInsightTask({} as never);
    expect(start).not.toHaveBeenCalled();
    vi.mocked(loadScheduleStates).mockRejectedValue(new Error("down"));
    await expect(startInsightTask({} as never)).resolves.toBeUndefined();
  });
});

it("lets only managers change anything", async () => {
  access(false);
  expect((await enable()).status).toBe(403);
  expect((await send("/run?siteId=site-1", "POST")).status).toBe(403);
  expect((await send("?siteId=site-1")).status).toBe(200);
  expect(
    db.prepare("SELECT COUNT(*) AS n FROM site_insight_settings").get(),
  ).toMatchObject({ n: 0 });
});

describe("found insights", () => {
  const signal = {
    metric: "source",
    name: "news.example",
    value: 90,
    expected: 10,
    window: "day",
    change: 8,
    strong: true,
    day: 100,
  };
  beforeEach(() => {
    const insert = db.prepare(`INSERT INTO site_insights (id, site_id, family,
      direction, status, important, start_day, last_day, time_zone, data_json,
      created_at, updated_at)
      VALUES (?, ?, 'traffic', 'up', ?, 1, 100, ?, 'UTC', ?, 1, 1)`);
    const data = JSON.stringify({
      signals: [signal],
      peak: 80,
      automated: false,
      weekly: false,
      rebased: false,
    });
    insert.run("a", "site-1", "open", 101, data);
    insert.run("b", "site-1", "recovered", 100, data);
    insert.run("other", "site-2", "open", 101, data);
    db.exec(`INSERT INTO site_insight_changes (insight_id, site_id, kind, day,
        notifiable, data_json, created_at)
      VALUES ('a', 'site-1', 'new', 100, 1, '${JSON.stringify({ lead: signal })}', 1)`);
  });

  it("come page by page and filtered", async () => {
    const first = await send("?siteId=site-1&limit=1");
    expect(first.body).toMatchObject({ items: [{ id: "a" }], next: "101.a" });
    const second = await send("?siteId=site-1&limit=1&cursor=101.a");
    expect(second.body).toMatchObject({ items: [{ id: "b" }], next: null });
    const recovered = await send("?siteId=site-1&status=recovered");
    expect(recovered.body).toMatchObject({ items: [{ id: "b" }] });
  });

  it.each(["limit=0", "cursor=a", "category=x", "status=trend", "important=0"])(
    "reject %s",
    async (query) => {
      expect((await send(`?siteId=site-1&${query}`)).status).toBe(400);
    },
  );

  it("take a decision of managers", async () => {
    const { items } = (await send("?siteId=site-1")).body as InsightPage;
    const { updatedAt } = items.find(({ id }) => id === "a")!;
    const decide = (id: string, handling: unknown, seenAt = updatedAt) =>
      send(`/${id}/handling?siteId=site-1`, "PUT", { handling, seenAt });
    expect((await decide("a", "ignored", updatedAt - 1)).status).toBe(409);
    expect((await decide("a", "ignored")).status).toBe(200);
    expect((await decide("a", "later")).status).toBe(400);
    expect((await decide("other", "ignored")).status).toBe(404);
    expect((await send("?siteId=site-1&status=handled")).body).toMatchObject({
      items: [{ id: "a", handling: "ignored", handledBy: "owner" }],
    });
    access(false);
    expect((await decide("a", null)).status).toBe(403);
  });

  it("tell their course, but never the ones of another site", async () => {
    expect(await send("/a?siteId=site-1")).toMatchObject({
      status: 200,
      body: {
        changes: [{ kind: "new", day: 100, lead: signal }],
        series: [],
      },
    });
    expect((await send("/other?siteId=site-1")).status).toBe(404);
  });
});

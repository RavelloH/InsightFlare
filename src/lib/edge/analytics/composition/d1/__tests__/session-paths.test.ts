import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPathDiagram } from "@/components/dashboard/site-pages/paths/path-diagram";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  handleSessionsContract,
  handleVisitorsContract,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/journeys";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { handleSessionPathsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/session-paths";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract/index";
import {
  mergePath,
  mergePathIds,
  MORE_STEPS,
  type SessionPathReport,
  type SessionPathSelection,
  sessionPathSelectionParams,
  sessionPathTarget,
} from "@/lib/session-paths/report";

const MINUTE = 60_000;
const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00.000Z");
const TO = FROM + 3 * DAY;
const EVENTS: Record<string, number> = {
  signup: 7,
  play: 8,
  "#engagement": -130,
  "@purchase": -1,
};

let db: DatabaseSync;
let env: Env;
let ids = 0;

/** A page (`/path`) or event of a session, at a minute of the period. */
function record(
  session: string,
  name: string,
  minute: number,
  { country = "", visit = null as string | null } = {},
) {
  ids += 1;
  const at = FROM + minute * MINUTE;
  if (name.startsWith("/"))
    db.prepare(
      `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, country)
       VALUES (?, 'site-1', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?)`,
    ).run(`v${ids}`, `of-${session}`, session, at, at + 1000, name, country);
  else
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        visit_id, session_id, visitor_id, properties_json, node_count, payload_bytes)
       VALUES (1, ?, ?, ?, ?, 'browser', ?, ?, ?, ?, 4, 40)`,
    ).run(
      `e${ids}`,
      EVENTS[name]!,
      at,
      at,
      visit,
      visit ? null : session,
      visit ? null : `of-${session}`,
      name === "@purchase"
        ? JSON.stringify({ orderId: `${ids}`, amountMinor: 5, currency: "USD" })
        : "{}",
    );
  return `v${ids}`;
}
/** One step per minute. */
const session = (id: string, ...names: string[]) =>
  names.forEach((name, index) => record(id, name, index + 1));

async function request<Data>(
  handler: typeof handleSessionPathsContract,
  params: Record<string, string>,
  filter?: string,
): Promise<Data> {
  const url = new URL("https://app.test/api/private/any");
  for (const [key, value] of Object.entries({
    from: String(FROM),
    to: String(TO),
    timeZone: "UTC",
    ...params,
  }))
    url.searchParams.set(key, value);
  if (filter)
    for (const [key, value] of serializeFilterParams(
      parseFilterDsl(filter, analyticsFilterRegistry),
      analyticsFilterRegistry,
    ))
      url.searchParams.append(key, value);
  const response = await handler(env, "site-1", url, {
    request: new Request("https://app.test/"),
  } as never);
  const body = (await response.json()) as { data: Data };
  if (response.status !== 200)
    throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body.data;
}
const read = (params: Record<string, string> = {}, filter?: string) =>
  request<SessionPathReport>(handleSessionPathsContract, params, filter);

/** The sessions that the list shows for a place in the paths, page by page. */
async function listed(
  params: Record<string, string>,
  selection: SessionPathSelection | null = null,
  filter?: string,
) {
  const found: string[] = [];
  let cursor: string | null = null;
  do {
    const page: {
      items: { sessionId: string }[];
      pagination: { nextCursor: string | null };
    } = await request(
      handleSessionsContract,
      {
        analysisType: "path",
        limit: "40",
        ...params,
        ...sessionPathSelectionParams(selection),
        ...(cursor ? { cursor } : {}),
      },
      filter,
    );
    found.push(...page.items.map(({ sessionId }) => sessionId));
    cursor = page.pagination.nextCursor;
  } while (cursor);
  return found.sort();
}

const short = (node: string | null) =>
  node === null
    ? "end"
    : node.replace(/^(?:page|event:custom|event:system):/, "") || "other";
const paths = (report: SessionPathReport) =>
  Object.fromEntries(
    report.paths.map(({ steps, more, sessions }) => [
      steps.map(short).join(" > ") + (more ? " …" : ""),
      sessions,
    ]),
  );
const flows = (report: SessionPathReport) =>
  Object.fromEntries(
    report.flows.map(({ step, source, target, sessions }) => [
      `${step}: ${short(source)} > ${short(target)}`,
      sessions,
    ]),
  );

beforeEach(() => {
  ids = 0;
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1');
    PRAGMA foreign_keys = OFF;
    INSERT INTO sites(id, team_id, name, domain, created_at)
      VALUES ('site-1', 'team-1', 'Shop', 'shop.test', ${FROM / 1000 - 30_000_000});
    INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup'), (8, 1, 'play');`);
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    SITE_SETTINGS_KV: { get: async () => null },
  } as unknown as Env;
});

afterEach(() => db.close());

describe("session paths", () => {
  it("follows the pages of each session from its first one", async () => {
    expect(operationForQueryRoute("session-paths")).toBe("session-paths");
    // The second visit to the same page in a row is not a step.
    session("a", "/", "/", "/pricing", "/signup");
    session("b", "/", "/pricing");
    session("c", "/blog");
    const report = await read();
    expect(report).toMatchObject({
      total: 3,
      sessions: 3,
      averageSteps: 2,
      single: 1,
      other: null,
    });
    expect(paths(report)).toEqual({
      "/ > /pricing > /signup": 1,
      "/ > /pricing": 1,
      "/blog": 1,
    });
    expect(flows(report)).toEqual({
      "1: / > /pricing": 2,
      "1: /blog > end": 1,
      "2: /pricing > /signup": 1,
      "2: /pricing > end": 1,
      "3: /signup > end": 1,
    });
  });

  it("starts or ends at the first occurrence of a page", async () => {
    session("a", "/", "/pricing", "/docs", "/pricing", "/signup");
    session("b", "/blog", "/pricing");
    session("c", "/blog");
    const forward = await read({ start: "page:/pricing" });
    expect(forward).toMatchObject({ total: 3, sessions: 2, single: 1 });
    expect(paths(forward)).toEqual({
      "/pricing > /docs > /pricing > /signup": 1,
      "/pricing": 1,
    });
    const backward = await read({
      end: "page:/pricing",
      direction: "backward",
    });
    expect(paths(backward)).toEqual({
      "/ > /pricing": 1,
      "/blog > /pricing": 1,
    });
    expect(flows(backward)).toEqual({
      "1: /pricing > /": 1,
      "1: /pricing > /blog": 1,
      "2: / > end": 1,
      "2: /blog > end": 1,
    });
    expect(await read({ start: "page:/none" })).toMatchObject({
      total: 3,
      sessions: 0,
      averageSteps: null,
      paths: [],
      flows: [],
    });
  });

  it("shows what is between a start and an end", async () => {
    session("a", "/end", "/", "/x", "/y", "/end", "/z", "/end");
    session("b", "/", "/end");
    session("c", "/", "/x");
    session("d", "/end");
    for (const direction of ["forward", "backward"]) {
      const report = await read({
        start: "page:/",
        end: "page:/end",
        direction,
      });
      expect(report).toMatchObject({
        total: 4,
        started: 3,
        sessions: 2,
        single: 0,
        direct: 1,
      });
      expect(paths(report)).toEqual({ "/ > /x > /y > /end": 1, "/ > /end": 1 });
    }
    // The end is no step of its own, and stays if the path is too long.
    const short = await read({ start: "page:/", end: "page:/end", steps: "3" });
    expect(short.paths[0]).toEqual({
      steps: ["page:/", "page:/end"],
      more: false,
      sessions: 1,
    });
    expect(short.paths[1]).toEqual({
      steps: ["page:/", "page:/x", "page:/end"],
      more: true,
      sessions: 1,
    });
    expect(short.flows).toHaveLength(3);
    expect(short.flows).toEqual(
      expect.arrayContaining([
        { step: 1, source: "page:/", target: null, sessions: 1 },
        { step: 1, source: "page:/", target: "page:/x", sessions: 1 },
        { step: 2, source: "page:/x", target: MORE_STEPS, sessions: 1 },
      ]),
    );
    const end = await read({ end: "page:/end" });
    expect(end).toMatchObject({ total: 4, started: 4, sessions: 3, single: 2 });
    expect(paths(end)).toEqual({ "/end": 2, "/ > /end": 1 });
  });

  it("goes back from the end of sessions, and marks what it leaves out", async () => {
    session("a", "/1a", "/2a", "/3a", "/4a");
    const last = await read({ direction: "backward", steps: "3" });
    expect(last.paths).toEqual([
      {
        steps: ["page:/2a", "page:/3a", "page:/4a"],
        more: true,
        sessions: 1,
      },
    ]);
    expect(last.averageSteps).toBe(4);
    expect(paths(await read({ steps: "3" }))).toEqual({
      "/1a > /2a > /3a …": 1,
    });
  });

  it("shows events, alone or between pages", async () => {
    const visit = record("a", "/", 1);
    // An event at the time of a page belongs after it.
    record("a", "signup", 1, { visit });
    record("a", "#engagement", 2);
    record("a", "/app", 3);
    record("a", "@purchase", 4);
    session("b", "/");
    expect(paths(await read({ nodes: "both" }))).toEqual({
      "/ > signup > /app > @purchase": 1,
      "/": 1,
    });
    const events = await read({ nodes: "events" });
    expect(events).toMatchObject({ total: 2, sessions: 1 });
    expect(paths(events)).toEqual({ "signup > @purchase": 1 });
    // The pages after an event, which itself is not a page.
    expect(paths(await read({ start: "event:custom:signup" }))).toEqual({
      "signup > /app": 1,
    });
    expect(
      paths(
        await read({
          nodes: "events",
          end: "page:/app",
          direction: "backward",
        }),
      ),
    ).toEqual({ "signup > /app": 1 });
    expect(paths(await read({ start: "event:system:#engagement" }))).toEqual({
      "#engagement > /app": 1,
    });
  });

  it("leaves out pages and events, and joins what is around them", async () => {
    session("a", "/", "/login", "/", "/pricing");
    session("b", "/login");
    session("c", "/", "signup", "/p/1", "/pricing");
    const exclude = (...nodes: string[]) => ({
      exclude: JSON.stringify(nodes),
    });
    const report = await read(exclude("page:/login"));
    expect(report).toMatchObject({ total: 3, sessions: 2 });
    expect(paths(report)).toEqual({
      "/ > /pricing": 1,
      "/ > /p/:id > /pricing": 1,
    });
    // The rule for numbers also holds here.
    expect(
      paths(
        await read({
          nodes: "both",
          ...exclude("page:/login", "page:/p/2", "event:custom:signup"),
        }),
      ),
    ).toEqual({ "/ > /pricing": 2 });
    // It can still start a path, but is no step after that.
    expect(
      paths(await read({ start: "page:/", ...exclude("page:/") })),
    ).toEqual({ "/ > /login > /pricing": 1, "/ > /p/:id > /pricing": 1 });
    expect(await listed(exclude("page:/login"))).toEqual(["a", "c"]);
  });

  it("only counts the sessions through all chosen steps", async () => {
    session("a", "/", "/pricing", "/signup");
    session("b", "/", "/pricing");
    session("c", "/blog", "/pricing", "/signup");
    session("d", "/");
    const through = (...items: [number, string | null][]) => ({
      through: JSON.stringify(items),
    });
    const report = await read(through([2, "page:/pricing"]));
    expect(report).toMatchObject({ total: 4, started: 4, sessions: 3 });
    const both = through([3, null], [2, "page:/pricing"]);
    expect(paths(await read(both))).toEqual({ "/ > /pricing": 1 });
    expect(await listed(both)).toEqual(["b"]);
    expect(
      await listed(through([1, "page:/"]), { step: 2, node: "page:/pricing" }),
    ).toEqual(["a", "b"]);
    // How many have the start does not depend on what comes next.
    for (const end of [{}, { end: "page:/signup" }] as Record<string, string>[])
      expect(
        await read({
          start: "page:/",
          ...end,
          ...through([2, "page:/pricing"]),
        }),
      ).toMatchObject({ started: 3, sessions: end.end ? 1 : 2 });
  });

  it("counts the same sessions in total whatever the paths are", async () => {
    session("a", "/", "signup");
    // Its page is from before the period.
    session("b", "signup");
    for (const params of [
      { nodes: "both" },
      { nodes: "both", start: "page:/" },
      { nodes: "both", exclude: '["event:custom:signup"]' },
      { nodes: "both", through: '[[1,"page:/"]]' },
    ] as Record<string, string>[])
      expect((await read(params)).total).toBe(2);
  });

  it("merges the numbers and UUIDs of addresses like the interface", async () => {
    const id = "0b8E4c52-9a1f-4c1e-8a57-d2f3a4b5c6d7";
    const addresses = [
      "/orders/12",
      "/orders/12/",
      `/u/${id}/edit`,
      `/u/${id}x`,
      "/2026/08/post-1",
      "/a-b-c-d-e",
      '/q/7/"quoted"\\x',
      "/12a",
      `/u/${id.replaceAll("-", "_")}`,
      "/ünï/3",
      "/u/abcdefab-cdefabcdef-abcd-efab-cdefabcd",
      "//5",
      "",
    ];
    addresses.forEach((address, index) => {
      db.prepare(
        `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
          last_activity_at, pathname, hostname)
         VALUES (?, 'site-1', 1, 'x', ?, 'finalized', ?, ?, ?, 'shop.test')`,
      ).run(`m${index}`, `m${index}`, FROM, FROM, address);
    });
    const names = (report: SessionPathReport) =>
      report.paths.flatMap(({ steps, sessions }) =>
        Array.from({ length: sessions }, () => steps[0]),
      );
    expect(names(await read()).sort()).toEqual(
      addresses.map((address) => `page:${mergePathIds(address)}`).sort(),
    );
    expect(mergePathIds(addresses[0]!)).toBe("/orders/:id");
    expect(mergePathIds(addresses[2]!)).toBe("/u/:id/edit");
    expect(names(await read({ ids: "keep" })).sort()).toEqual(
      addresses.map((address) => `page:${address}`).sort(),
    );
    // The anchor follows the same rule.
    expect((await read({ start: "page:/orders/99" })).sessions).toBe(1);
    expect(
      (await read({ start: "page:/orders/99", ids: "keep" })).sessions,
    ).toBe(0);
  });

  it("cuts addresses off after some directories like the interface", async () => {
    const addresses = [
      "/",
      "/blog",
      "/blog/",
      "/blog/a",
      "/blog/a/",
      "/blog/2026/a",
      "/blog/2026/b/c",
      "/orders/12/items",
      "/orders/12",
      "//a/b",
      "/blog//x",
      "/ünï/ä/b",
      '/q/"x"/y',
      "blog/a/b/c",
      "",
    ];
    addresses.forEach((address, index) => {
      db.prepare(
        `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
          last_activity_at, pathname, hostname)
         VALUES (?, 'site-1', 1, 'x', ?, 'finalized', ?, ?, ?, 'shop.test')`,
      ).run(`m${index}`, `m${index}`, FROM, FROM, address);
    });
    for (const directories of [1, 2] as const)
      for (const mergeIds of [true, false]) {
        const { paths } = await read({
          directories: String(directories),
          ...(mergeIds ? {} : { ids: "keep" }),
        });
        expect(
          paths
            .flatMap(({ steps, sessions }) =>
              Array.from({ length: sessions }, () => steps[0]),
            )
            .sort(),
        ).toEqual(
          addresses
            .map(
              (address) =>
                `page:${mergePath(address, { mergeIds, directories })}`,
            )
            .sort(),
        );
      }
    const merged = (address: string, directories: 1 | 2) =>
      mergePath(address, { mergeIds: true, directories });
    expect(merged("/blog/2026/a", 1)).toBe("/blog/*");
    expect(merged("/blog/2026/a", 2)).toBe("/blog/:id/*");
    // The directory itself is a page of its own.
    expect(merged("/blog/", 1)).toBe("/blog/");
    // Any address of the directory stands for it.
    for (const start of ["page:/blog/none", "page:/blog/*"])
      expect((await read({ start, directories: "1" })).sessions).toBe(5);
    expect(
      await listed({ directories: "1" }, { step: 1, node: "page:/orders/*" }),
    ).toHaveLength(2);
  });

  it("shows where sessions go that miss the end", async () => {
    session("a", "/", "/pricing", "/signup");
    session("b", "/", "/pricing", "/docs");
    session("c", "/signup", "/", "/blog");
    session("d", "/blog");
    session("e", "/");
    const params = { start: "page:/", end: "page:/signup", missed: "1" };
    const report = await read(params);
    expect(report).toMatchObject({
      total: 5,
      started: 4,
      sessions: 3,
      single: 1,
    });
    expect(paths(report)).toEqual({
      "/ > /pricing > /docs": 1,
      "/ > /blog": 1,
      "/": 1,
    });
    // They are over after their last step.
    expect(flows(report)["2: /blog > end"]).toBe(1);
    expect(await listed(params)).toEqual(["b", "c", "e"]);
    expect(await listed(params, { step: 2, node: null })).toEqual(["e"]);
    expect(
      paths(await read({ ...params, direction: "backward", steps: "3" })),
    ).toEqual(paths(report));
    // Without a start, the end is nowhere in the session.
    expect(await listed({ end: "page:/signup", missed: "1" })).toEqual([
      "b",
      "d",
      "e",
    ]);
    // The end can be something that is no step.
    record("b", "signup", 9);
    expect(
      await listed({
        start: "page:/",
        end: "event:custom:signup",
        missed: "1",
      }),
    ).toEqual(["a", "c", "e"]);
  });

  it("selects whole sessions with the filter", async () => {
    session("a", "/", "/pricing", "/signup");
    session("b", "/", "/blog");
    record("c", "/", 1, { country: "DE" });
    const report = await read({}, 'page.path eq "/pricing"');
    expect(report.total).toBe(1);
    expect(paths(report)).toEqual({ "/ > /pricing > /signup": 1 });
    expect((await read({}, 'geo.country eq "DE"')).total).toBe(1);
  });

  it("adds up what does not fit", async () => {
    for (let index = 0; index < 12; index += 1) {
      const name = String.fromCharCode(97 + index);
      session(`${name}1`, "/", `/${name}`);
      if (index < 2) session(`${name}2`, "/", `/${name}`);
    }
    const report = await read({ limit: "5" });
    expect(report.paths).toHaveLength(5);
    expect(report.other).toEqual({ paths: 7, sessions: 7 });
    expect(report.sessions).toBe(14);
    const first = report.flows.filter(({ step }) => step === 1);
    expect(first).toHaveLength(9);
    expect(first[0]!.sessions + first[1]!.sessions).toBeGreaterThan(5);
    expect(flows(report)["1: / > other"]).toBe(4);
    expect(flows(report)["2: other > end"]).toBe(4);
  });

  it("agrees with a direct calculation", async () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return Math.floor((seed / 2_147_483_647) * limit);
    };
    const names = ["/", "/a", "/b", "/c", "/p/1", "/p/2", "signup", "play"];
    const sessions = Array.from({ length: 150 }, (_, index) => {
      const steps = Array.from(
        { length: 1 + random(12) },
        () => names[random(names.length)]!,
      );
      session(`r${index}`, ...steps);
      return steps;
    });
    const node = (name: string) =>
      name.startsWith("/") ? mergePathIds(name) : name;
    for (const [nodes, excluded] of [
      ["pages", []],
      ["events", []],
      ["both", []],
      ["both", ["/b", "play"]],
      ["pages", ["/a", "/p/:id"]],
    ] as [string, string[]][])
      for (const direction of ["forward", "backward"])
        for (const [start, end] of [
          [null, null],
          ["/a", null],
          ["/p/:id", null],
          ["signup", null],
          [null, "/a"],
          [null, "signup"],
          ["/a", "/b"],
          ["/a", "/a"],
          ["signup", "/p/:id"],
          ["/c", "play"],
        ] as const) {
          const isStep = (name: string) =>
            !excluded.includes(name) &&
            (nodes === "both" || name.startsWith("/") === (nodes === "pages"));
          const expected = new Map<string, number>();
          // Sessions with the same second step.
          const second = new Map<string, number>();
          let started = 0;
          for (const names of sessions) {
            const all = names
              .map(node)
              .filter((name) => isStep(name) || name === start || name === end);
            const from = start === null ? 0 : all.indexOf(start);
            if (from < 0) continue;
            started += 1;
            const to =
              end === null
                ? all.length
                : all.findIndex(
                    (name, index) =>
                      name === end &&
                      name !== all[index - 1] &&
                      (start === null || index > from),
                  );
            if (to < 0) continue;
            const kept = all.filter(
              (name, index) =>
                index >= from &&
                index <= to &&
                (isStep(name) ||
                  (start !== null && index === from) ||
                  index === to),
            );
            const steps = kept.filter(
              (name, index) => name !== kept[index - 1],
            );
            if (!steps.length) continue;
            const cut = steps.length > 5;
            const forward = direction === "forward";
            const bounded = (forward ? end : start) !== null;
            // The chosen step at the other side always stays.
            const shown = !cut
              ? steps
              : forward
                ? bounded
                  ? [...steps.slice(0, 4), steps.at(-1)!]
                  : steps.slice(0, 5)
                : bounded
                  ? [steps[0]!, ...steps.slice(-4)]
                  : steps.slice(-5);
            const key = shown.join(" > ") + (cut ? " …" : "");
            expected.set(key, (expected.get(key) ?? 0) + 1);
            const next = steps.at(forward ? 1 : -2);
            if (next !== undefined && steps.length > (bounded ? 2 : 1))
              second.set(next, (second.get(next) ?? 0) + 1);
          }
          const anchor = (name: string) =>
            name.startsWith("/") ? `page:${name}` : `event:custom:${name}`;
          const params = {
            nodes,
            direction,
            ...(start === null ? {} : { start: anchor(start) }),
            ...(end === null ? {} : { end: anchor(end) }),
            ...(excluded.length
              ? { exclude: JSON.stringify(excluded.map(anchor)) }
              : {}),
          };
          const report = await read(params);
          const [next, count2] = [...second][0] ?? ["/none", 0];
          if (end) {
            const missed = await read({ ...params, missed: "1" });
            // Those without any step have no path.
            const reached = report.sessions + missed.sessions;
            expect(missed.total).toBe(report.total);
            if (start) expect(reached).toBe(started);
            else expect(reached).toBeLessThanOrEqual(started);
          }
          expect(
            (
              await read({
                ...params,
                through: JSON.stringify([[2, anchor(next)]]),
              })
            ).sessions,
          ).toBe(count2);
          if (start && end) expect(report.started).toBe(started);
          expect(paths(report)).toEqual(Object.fromEntries(expected));
          // Everything that reaches a step leaves it, or ends there.
          const count = (rows: SessionPathReport["flows"]) =>
            rows.reduce((total, row) => total + row.sessions, 0);
          const goesOn = ({ target }: { target: string | null }) =>
            target !== null && target !== MORE_STEPS;
          for (const step of [2, 3, 4])
            expect(
              count(
                report.flows.filter(
                  (row) => row.step === step - 1 && goesOn(row),
                ),
              ),
            ).toBe(count(report.flows.filter((row) => row.step === step)));
          // All paths reach the chosen step at the other side.
          if ((direction === "forward" ? end : start) !== null)
            expect(
              report.single + count(report.flows.filter((row) => !goesOn(row))),
            ).toBe(report.sessions);
        }
  }, 30_000);

  it("lists the sessions of a step", async () => {
    session("a", "/", "/pricing", "/signup");
    session("b", "/", "/pricing");
    session("c", "/", "/blog", "/pricing");
    session("d", "/");
    const at = (step: number, node: string | null) => ({ step, node });
    expect(await listed({}, at(2, "page:/pricing"))).toEqual(["a", "b"]);
    expect(await listed({}, at(3, "page:/pricing"))).toEqual(["c"]);
    // These are over before the step.
    expect(await listed({}, at(2, null))).toEqual(["d"]);
    expect(await listed({}, at(3, null))).toEqual(["b"]);
    expect(await listed({ start: "page:/blog" })).toEqual(["c"]);
    expect(
      await listed({}, at(2, "page:/pricing"), 'page.path eq "/signup"'),
    ).toEqual(["a"]);
    for (const params of [
      { analysisStep: "6", analysisNode: "page:/" },
      { analysisStep: "0", analysisNode: "page:/" },
      { analysisStep: "1" },
      { analysisStep: "2", analysisNode: "" },
      { analysisNode: "page:/" },
      { analysisPath: "page:/" },
      { analysisPath: "[[],false]" },
      { analysisPath: '[["/"],false]' },
      { analysisPath: '[["page:/"],1]' },
      { analysisPath: '[["page:/"],true]' },
      { analysisPath: '[["page:/"],false]', analysisStep: "2" },
      { analysisPath: '[["page:/","page:/a"],false]', steps: "1" },
      { nodes: "sessions" },
    ] as Record<string, string>[])
      await expect(listed(params)).rejects.toThrow("400");
    await expect(
      request(handleVisitorsContract, { analysisType: "path" }),
    ).rejects.toThrow("400");
  });

  it("lists as many sessions as the diagram shows", async () => {
    let seed = 11;
    const random = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return Math.floor((seed / 2_147_483_647) * limit);
    };
    const names = ["/", "/a", "/b", "/p/1", "/p/2", "signup", "play"];
    for (let index = 0; index < 100; index += 1)
      session(
        `r${index}`,
        ...Array.from(
          { length: 1 + random(9) },
          () => names[random(names.length)]!,
        ),
      );
    let choices = 0;
    for (const params of [
      {},
      { nodes: "both", direction: "backward" },
      { nodes: "events", start: "page:/a" },
      { nodes: "both", steps: "3", end: "event:custom:signup" },
      { start: "page:/p/:id", end: "page:/a", direction: "backward" },
      { start: "page:/p/1", ids: "keep" },
      { directories: "1", start: "page:/p/*" },
      { nodes: "both", start: "page:/a", end: "page:/b", missed: "1" },
      {
        nodes: "both",
        steps: "3",
        direction: "backward",
        start: "page:/a",
        end: "event:custom:play",
        missed: "1",
      },
      {
        nodes: "both",
        exclude: '["page:/b","event:custom:play"]',
        through: '[[2,"page:/a"]]',
      },
    ] as Record<string, string>[]) {
      const report = await read(params);
      const direction =
        params.direction === "backward" ? "backward" : "forward";
      const target = sessionPathTarget({
        direction,
        start: params.start ?? null,
        end: params.end ?? null,
        missed: params.missed === "1",
      });
      for (const path of report.paths.slice(0, 12))
        expect(
          await listed(params, path),
          `${JSON.stringify(params)} ${JSON.stringify(path)}`,
        ).toHaveLength(path.sessions);
      const diagram = createPathDiagram(
        report.flows,
        direction,
        {
          node: String,
          other: "",
          end: "",
          more: "",
          single: "",
          target: "",
          step: String,
        },
        () => [],
        target === null ? null : { node: target, single: report.single },
      );
      for (const { id, selectable } of diagram.nodes) {
        if (!selectable) continue;
        const through = (side: "source" | "target") =>
          diagram.links.reduce(
            (sum, link) => sum + (link[side] === id ? link.value : 0),
            0,
          );
        choices += 1;
        expect(
          await listed(params, diagram.choices.get(id)!.position),
          `${JSON.stringify(params)} ${id}`,
        ).toHaveLength(Math.max(through("source"), through("target")));
      }
    }
    expect(choices).toBeGreaterThan(80);
  }, 30_000);

  it("rejects unknown options", async () => {
    const invalid: Record<string, string>[] = [
      { missed: "1" },
      { end: "page:/", missed: "0" },
      { directories: "3" },
      { nodes: "sessions" },
      { direction: "up" },
      { steps: "4" },
      { start: "/pricing" },
      { start: "purchase" },
      { start: "event:signup" },
      { end: "/pricing" },
      { ids: "1" },
      { exclude: "page:/" },
      { exclude: '["purchase"]' },
      { exclude: "[1]" },
      {
        exclude: JSON.stringify(
          Array.from({ length: 21 }, (_, index) => `page:/a${index}`),
        ),
      },
      { through: '[["1","page:/"]]' },
      { through: "[[1,null]]" },
      { through: '[[6,"page:/"]]' },
      { through: '[[2,"page:/"],[2,"page:/a"]]' },
      { through: '[2,"page:/"]' },
    ];
    for (const params of invalid)
      await expect(read(params)).rejects.toThrow("400");
  });
});

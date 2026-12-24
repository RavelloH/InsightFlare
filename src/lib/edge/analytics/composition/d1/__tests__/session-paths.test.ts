import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { handleSessionPathsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/session-paths";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract/index";
import {
  mergePathIds,
  type SessionPathReport,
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

async function read(
  params: Record<string, string> = {},
  filter?: string,
): Promise<SessionPathReport> {
  const url = new URL("https://app.test/api/private/session-paths");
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
  const response = await handleSessionPathsContract(env, "site-1", url, {
    request: new Request("https://app.test/"),
  } as never);
  const body = (await response.json()) as { data: SessionPathReport };
  if (response.status !== 200)
    throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body.data;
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
    const forward = await read({ anchor: "page:/pricing" });
    expect(forward).toMatchObject({ total: 3, sessions: 2, single: 1 });
    expect(paths(forward)).toEqual({
      "/pricing > /docs > /pricing > /signup": 1,
      "/pricing": 1,
    });
    const backward = await read({
      anchor: "page:/pricing",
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
    expect(await read({ anchor: "page:/none" })).toMatchObject({
      total: 3,
      sessions: 0,
      averageSteps: null,
      paths: [],
      flows: [],
    });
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
    expect(paths(await read({ anchor: "event:custom:signup" }))).toEqual({
      "signup > /app": 1,
    });
    expect(
      paths(
        await read({
          nodes: "events",
          anchor: "page:/app",
          direction: "backward",
        }),
      ),
    ).toEqual({ "signup > /app": 1 });
    expect(paths(await read({ anchor: "event:system:#engagement" }))).toEqual({
      "#engagement > /app": 1,
    });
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
    expect((await read({ anchor: "page:/orders/99" })).sessions).toBe(1);
    expect(
      (await read({ anchor: "page:/orders/99", ids: "keep" })).sessions,
    ).toBe(0);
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
    for (const nodes of ["pages", "events", "both"])
      for (const direction of ["forward", "backward"])
        for (const anchor of [null, "/a", "/p/:id", "signup"]) {
          const expected = new Map<string, number>();
          for (const names of sessions) {
            const all = names.map(node);
            const at = anchor === null ? null : all.indexOf(anchor);
            if (at === -1) continue;
            const kept = all.flatMap((name, index) =>
              (nodes === "both" ||
                name.startsWith("/") === (nodes === "pages") ||
                index === at) &&
              (at === null ||
                (direction === "forward" ? index >= at : index <= at))
                ? [name]
                : [],
            );
            const steps = kept.filter(
              (name, index) => name !== kept[index - 1],
            );
            if (!steps.length) continue;
            const shown =
              direction === "forward" ? steps.slice(0, 5) : steps.slice(-5);
            const key =
              shown.join(" > ") + (steps.length > shown.length ? " …" : "");
            expected.set(key, (expected.get(key) ?? 0) + 1);
          }
          const report = await read({
            nodes,
            direction,
            ...(anchor === null
              ? {}
              : {
                  anchor: anchor.startsWith("/")
                    ? `page:${anchor}`
                    : `event:custom:${anchor}`,
                }),
          });
          expect(paths(report)).toEqual(Object.fromEntries(expected));
          // Everything that reaches a step leaves it, or ends there.
          for (const step of [2, 3, 4]) {
            const sum = (rows: SessionPathReport["flows"]) =>
              rows.reduce((total, row) => total + row.sessions, 0);
            expect(
              sum(
                report.flows.filter(
                  (row) => row.step === step - 1 && row.target !== null,
                ),
              ),
            ).toBe(sum(report.flows.filter((row) => row.step === step)));
          }
        }
  });

  it("rejects unknown options", async () => {
    const invalid: Record<string, string>[] = [
      { nodes: "sessions" },
      { direction: "up" },
      { steps: "4" },
      { anchor: "/pricing" },
      { anchor: "purchase" },
      { anchor: "event:signup" },
      { ids: "1" },
    ];
    for (const params of invalid)
      await expect(read(params)).rejects.toThrow("400");
  });
});

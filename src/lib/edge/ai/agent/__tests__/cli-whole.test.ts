import { afterAll, describe, expect, it } from "vitest";

import { createCli } from "@/lib/edge/ai/agent/cli";
import { Ranges } from "@/lib/edge/ai/agent/ranges";

import {
  createWorld,
  LAST_7_DAYS,
  NOW,
  openCli,
  SITES,
  TIME_ZONE,
} from "./world";

const DAY = 86_400_000;
const world = createWorld();
afterAll(() => world.db.close());
const cli = openCli(world.env);
const RANGE = `site_pk = 1 AND started_at >= ${LAST_7_DAYS.from} AND started_at < ${NOW}`;
const count = (query: string) =>
  (
    world.db.prepare(`SELECT COUNT(*) AS n FROM (${query})`).get() as {
      n: number;
    }
  ).n;
const read = async (filter: string, range = "") =>
  (await cli.rows(`traffic --filter '${filter}' ${range}`))[0]!;

describe("conditions about whole sessions and visitors", () => {
  it("count what the help says they count", async () => {
    const pages = (id: string, n: number) =>
      count(
        `SELECT 1 FROM visits WHERE ${RANGE} GROUP BY ${id} HAVING COUNT(DISTINCT pathname) >= ${n}`,
      );
    const added = (n: number) =>
      count(`SELECT 1 FROM events e JOIN visits v USING (visit_id)
        WHERE v.site_pk = 1 AND e.event_name_id = 101
        AND e.occurred_at >= ${LAST_7_DAYS.from} AND e.occurred_at < ${NOW}
        GROUP BY v.visitor_id HAVING COUNT(*) >= ${n}`);
    const all = count(`SELECT DISTINCT visitor_id FROM visits WHERE ${RANGE}`);
    const expected = [
      ["countDistinct(PAGE -> path) gte 3", pages("visitor_id", 3)],
      [
        "$.sessions gte 2",
        count(
          `SELECT 1 FROM visits WHERE ${RANGE} GROUP BY visitor_id HAVING COUNT(DISTINCT session_id) >= 2`,
        ),
      ],
      ['count(EVENT { $.name eq "add" }) gte 2', added(2)],
      ['NOT EVENT { $.name eq "add" } exists', all - added(1)],
    ] as const;
    for (const [condition, visitors] of expected) {
      expect(visitors).toBeGreaterThan(0);
      expect(await read(`VISITOR { ${condition} } exists`)).toMatchObject({
        visitors,
      });
    }
    expect(
      await read("SESSION { countDistinct(PAGE -> path) gte 2 } exists"),
    ).toMatchObject({ sessions: pages("session_id", 2) });
    expect(
      await read(
        "VISITOR { time(last(PAGE)) lt @now-7d } exists",
        "--range 30d",
      ),
    ).toMatchObject({
      visitors:
        count(`SELECT 1 FROM visits WHERE site_pk = 1 GROUP BY visitor_id
        HAVING MAX(started_at) < ${NOW - 7 * DAY}
        AND MAX(started_at) >= ${NOW - 29 * DAY}`),
    });
  });

  it("mean the same without the last word", async () => {
    const short = await read(
      'VISITOR { EVENT { $.name eq "add" } AND NOT EVENT { $.name eq "@purchase" } }',
    );
    expect(short.visitors).toBeGreaterThan(0);
    expect(short).toEqual(
      await read(
        'VISITOR { EVENT { $.name eq "add" } exists AND NOT EVENT { $.name eq "@purchase" } exists } exists',
      ),
    );
    // Not where the selection is counted, or inside a value.
    expect(
      await read(
        'count(EVENT { $.name eq "add" }) gte 1 and page.path neq "}"',
      ),
    ).toMatchObject({ sessions: expect.any(Number) as number });
  });

  it("find no conditions inside of values", async () => {
    const { failed } = await cli.exec(
      `traffic --filter 'page.title neq "$.name eq " and page.path neq "x event.name eq "'`,
    );
    expect(failed).toBe(0);
  });

  it("know orders, and refuse what does not exist or is not shared", async () => {
    const orders = await read(
      'SESSION { EVENT { $.name eq "@purchase" } exists } exists',
    );
    expect(orders.sessions).toBeGreaterThan(0);
    const said = async (condition: string) =>
      (await cli.exec(`traffic --filter '${condition}'`)).text;
    expect(
      await said('VISITOR { count(EVENT { $.name eq "nope" }) gte 2 } exists'),
    ).toContain('No event "nope"');
    expect(
      await said('EVENT { $.payload("/product") eq "tee" } exists'),
    ).toContain("not shared");
    const unknown = await said('country eq "US"');
    expect(unknown).toContain("geo.country");
    expect(unknown).not.toContain("discover");
    // The help of MCP is not there for this assistant.
    const wrong = await said("count(VISIT) gte 2");
    expect(wrong).toContain("Error:");
    expect(wrong).not.toMatch(/discover|process_filter|query_/);
    expect(wrong).toContain("get_help topic filter");
  });

  it.each([
    ["goal 'countDistinct(PAGE -> path) gte 2'", "read traffic with"],
    [
      "goal Added --filter 'VISITOR { $.sessions gte 2 } exists'",
      "goal cannot be read for a part",
    ],
    [
      "goal Added --by day --filter 'SESSION { $.views gte 2 } exists'",
      "goal cannot be read for a part",
    ],
    [
      `funnel 'page.path eq "/"' 'count(EVENT) gte 2'`,
      "read traffic with the condition",
    ],
    [`attribution 'page.path eq "/tee"'`, "no other condition"],
    [`attribution 'VISITOR { $.views gte 2 } exists'`, "no other condition"],
    [`attribution 'NOT (count(EVENT) gte 2)'`, "no other condition"],
    ["attribution nope", 'No event "nope"'],
    // Names may look like this, too.
    ["attribution 'checkout (done)'", 'No event "checkout (done)"'],
    [`attribution 'event.key eq "system:#nope"'`, 'no event "#nope"'],
    [`attribution 'event.key eq "add"'`, "custom:"],
    ["funnel Buying --within 7d", "A saved one has its own time"],
    ["traffic --within 7d", "Only a funnel"],
    [
      `funnel 'page.path eq "/"' 'page.path eq "/tee"' --within soon`,
      "24h or 7d",
    ],
    [
      "traffic --range 2026-10-01..2026-12-20 --compare prev_month",
      "longer than a month",
    ],
  ])("explains %s", async (command, message) => {
    const { text, failed } = await cli.exec(command);
    expect(failed).toBe(1);
    expect(text).toContain(message);
  });
});

describe("names and steps", () => {
  it("does not repeat what failed in the same answer", async () => {
    const line = "traffic --by nothing";
    const { text, failed } = await createCli({
      env: world.env,
      userId: "owner",
      sites: SITES,
      details: false,
      page: LAST_7_DAYS,
      timeZone: TIME_ZONE,
      now: NOW,
      signal: new AbortController().signal,
      results: openCli(world.env).results,
      failed: new Set([line]),
    }).exec([line, "traffic"].join("\n"));
    expect(failed).toBe(1);
    expect(text).toContain("exactly the same failed before");
    expect(text).toContain("[r1] traffic");
  });

  it("credits an event that is given as a condition", async () => {
    const plain = await cli.rows("attribution add");
    expect(plain.length).toBeGreaterThan(0);
    expect(await cli.rows(`attribution 'event.name eq "add"'`)).toEqual(plain);
    expect(await cli.rows(`attribution 'event.key eq "custom:add"'`)).toEqual(
      plain,
    );
    expect(await cli.rows(`attribution 'event.name eq "@purchase"'`)).toEqual(
      await cli.rows("attribution purchase"),
    );
    expect((await cli.exec("attribution custom:add")).text).toContain(
      'No event "custom:add"',
    );
    // Another event of the system is known, though it never occurred here.
    expect(
      await cli.exec(`attribution 'event.key eq "system:#share"'`),
    ).toMatchObject({ failed: 0 });
    // An event that is called like an order or a goal is still an event.
    for (const name of ["purchase", "Added"])
      expect(
        (await cli.exec(`attribution 'event.name eq "${name}"'`)).text,
      ).toContain(`No event "${name}"`);
  });

  it("follows visitors over their sessions within a time", async () => {
    // The time begins when they first did the first step in the range.
    const reached = (hours: number) =>
      count(`SELECT DISTINCT first.visitor_id FROM (
          SELECT visitor_id, MIN(started_at) AS at FROM visits
          WHERE ${RANGE} AND pathname = '/tee' GROUP BY visitor_id) first
        JOIN visits v ON v.visitor_id = first.visitor_id
        JOIN events e ON e.visit_id = v.visit_id
        WHERE v.site_pk = 1 AND e.event_name_id = 101 AND e.occurred_at < ${NOW}
        AND e.occurred_at BETWEEN first.at AND first.at + ${hours * 3_600_000}`);
    for (const [within, hours] of [
      ["24h", 24],
      ["7d", 168],
    ] as const) {
      const rows = await cli.rows(
        `funnel 'page.path eq "/tee"' 'event.name eq "add"' --within ${within}`,
      );
      expect(rows[1]).toMatchObject({ visitors: reached(hours) });
      expect(rows[1]).not.toHaveProperty("sessions");
    }
  });
});

describe("the same dates of another month", () => {
  const ranges = new Ranges(NOW, TIME_ZONE);
  const before = (text: string, unit: "month" | "year" = "month") =>
    ranges.datesBefore(ranges.read(text), unit).label;

  it("takes a whole month for a whole month", () => {
    expect(before("last_month")).toBe("2026-10-01..2026-10-31 (31 days)");
    expect(before("2026-03-01..2026-03-31")).toBe(
      "2026-02-01..2026-02-28 (28 days)",
    );
    expect(before("2026-03-31")).toBe("2026-02-28..2026-02-28 (1 day)");
    expect(before("2026-03-30")).toBe("2026-02-28..2026-02-28 (1 day)");
    expect(before("2026-02-28")).toBe("2026-01-28..2026-01-28 (1 day)");
    expect(before("2025-02-28", "year")).toBe("2024-02-28..2024-02-28 (1 day)");
    expect(before("2025-02-01..2025-02-28", "year")).toBe(
      "2024-02-01..2024-02-29 (29 days)",
    );
    expect(before("2026-11-10..2026-11-12", "year")).toBe(
      "2025-11-10..2025-11-12 (3 days)",
    );
  });

  it("refuses hours that the shorter month does not have", () => {
    const noon = Date.parse("2026-03-31T12:00:00+08:00");
    const march = new Ranges(noon, TIME_ZONE);
    expect(() =>
      march.datesBefore(march.make(noon - DAY, noon), "month"),
    ).toThrow("no such dates");
  });

  it("ends at the same hour while the month goes on", () => {
    const { from, to } = ranges.datesBefore(ranges.read("this_month"), "month");
    expect(ranges.timeOf(from)).toBe("2026-11-01 00:00");
    expect(ranges.timeOf(to)).toBe(
      ranges.timeOf(NOW).replace("2026-12", "2026-11"),
    );
  });

  it("says when prev is not the month before", async () => {
    const said = async (options: string) =>
      (await cli.exec(`traffic ${options}`)).text;
    expect(await said("--range last_month --compare prev")).toContain(
      "that is --compare prev_month",
    );
    expect(await said("--range last_month --compare prev_month")).toContain(
      "compared with 2026-10-01..2026-10-31",
    );
    expect(await said("--compare prev")).not.toContain("prev_month");
  });
});

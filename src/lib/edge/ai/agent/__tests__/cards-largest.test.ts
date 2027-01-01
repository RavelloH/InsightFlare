import { afterAll, describe, expect, it, vi } from "vitest";

import type { AnswerCard } from "@/lib/ai/conversations";
import { cardQueries } from "@/lib/edge/ai/agent/card-query";
import { createCards } from "@/lib/edge/ai/agent/cards";

import {
  createWorld,
  memoryResults,
  NOW,
  openCli,
  SHOP,
  SITES,
  TIME_ZONE,
  TODAY,
} from "./world";

const DAY = 86_400_000;
const FROM = TODAY - 29 * DAY;
const TO = TODAY + DAY;
const page = { siteId: SHOP.id, from: FROM, to: TO };

/** A site with so many pages that all of them by day cannot be read. */
const world = createWorld();
{
  const put = world.db.prepare(
    `INSERT INTO visits(visit_id, site_pk, site_id, session_id, visitor_id, status,
      started_at, last_activity_at, pathname, title, hostname, referrer_host,
      country, device_type, browser, os, duration_ms)
    VALUES(?, 1, ?, ?, ?, 'complete', ?, ?, ?, ?, 'h', ?, ?, 'desktop', 'Chrome', 'Windows', 1000)`,
  );
  world.db.exec("BEGIN");
  let n = 0;
  for (let day = 0; day < 30; day++)
    for (let p = 0; p < 200; p++)
      for (let k = p < 8 ? 12 - p : 1; k > 0; k--) {
        const at = TODAY - day * DAY + (++n % 70_000) * 1000;
        put.run(
          `x${n}`,
          SHOP.id,
          `xs${n}`,
          `xv${n % 97}`,
          at,
          at,
          `/p/${p}`,
          `Title "${p}"`,
          `ref${p % 90}.example`,
          ["US", "DE", "FR", "JP"][n % 4]!,
        );
      }
  world.db.exec("COMMIT");
}
afterAll(() => world.db.close());

async function make(spec: object) {
  const saved: AnswerCard[] = [];
  const entry = { id: "c", title: "T", chart: "line", ...spec };
  const prepare = vi.spyOn(world.env.DB, "prepare");
  const { text, failed } = await createCards({
    env: world.env,
    userId: "owner",
    sites: SITES,
    details: false,
    page,
    timeZone: TIME_ZONE,
    now: NOW,
    signal: new AbortController().signal,
    results: memoryResults(),
    save: (card) => saved.push(card),
  }).exec([entry]);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(
    cardQueries([entry])[0]!,
  );
  prepare.mockRestore();
  return { text, failed, card: saved[0] };
}

/** The same rows from the database, the largest groups of the whole range. */
function expected(group: string, value: string, where = "1", from = FROM) {
  const source = `FROM visits WHERE site_pk = 1 AND started_at >= ${from} AND started_at < ${TO} AND ${where}`;
  return world.db
    .prepare(
      `SELECT CAST((started_at - ${from}) / ${DAY} AS INTEGER) * ${DAY} + ${from} AS time,
        ${group} AS name, ${value} AS value ${source}
        AND ${group} IN (SELECT ${group} ${source}
          GROUP BY 1 ORDER BY ${value} DESC, 1 LIMIT 5)
      GROUP BY 1, 2 ORDER BY 1, 2`,
    )
    .all()
    .map(({ time, name, value }) => `${time} ${name} ${value}`);
}
const rowsOf = (card: AnswerCard | undefined, group: string, value: string) =>
  card!.datasets[0]!.rows.map(({ values }) =>
    [values.time, values[group], values[value]]
      .map((cell) => (cell?.kind === "value" ? String(cell.value) : "-"))
      .join(" "),
  ).sort();
const byDay = (group: string, measures: string[], more = {}) => ({
  from: "visits",
  by: ["day", group],
  measures,
  ...more,
});
const top = [{ top: 5 }];
const ONLY = "only the 5 largest were read";

describe("the largest groups by day of a large site", () => {
  it.each([
    [
      "with a filter",
      byDay("pathname", ["views"], { filter: 'geo.country eq "US"' }),
      "pathname",
      "views",
      "count(*)",
      "country = 'US'",
    ],
    [
      "of several figures",
      byDay("pathname", ["views", "visitors"]),
      "pathname",
      "views",
      "count(*)",
      "1",
    ],
    [
      "of visitors",
      byDay("pathname", ["visitors"]),
      "pathname",
      "visitors",
      "count(DISTINCT visitor_id)",
      "1",
    ],
    ["of titles", byDay("title", ["views"]), "title", "views", "count(*)", "1"],
  ])("reads them %s", async (_name, data, group, value, sql, where) => {
    const { text, card } = await make({ data, steps: top });
    expect(text).toContain(ONLY);
    expect(rowsOf(card, group, value)).toEqual(
      expected(group, sql, where).sort(),
    );
  });

  it("reads where sessions came from", async () => {
    const { text, card } = await make({
      data: { from: "sessions", by: ["day", "source"], measures: ["sessions"] },
      steps: top,
      range: "last_30_days",
    });
    expect(text).toContain(ONLY);
    const names = new Set(
      rowsOf(card, "source", "sessions").map((row) => row.split(" ")[1]),
    );
    expect([...names].sort()).toEqual(
      [0, 1, 2, 3, 4].map((n) => `ref${n}.example`),
    );
    const sum = rowsOf(card, "source", "sessions").reduce(
      (total, row) => total + Number(row.split(" ")[2]),
      0,
    );
    expect(sum).toBe(
      world.db
        .prepare(
          `SELECT count(DISTINCT session_id) AS n FROM visits WHERE site_pk = 1
            AND started_at >= ? AND started_at < ?
            AND referrer_host IN ('ref0.example','ref1.example','ref2.example','ref3.example','ref4.example')`,
        )
        .get(FROM, TO)!.n,
    );
  });

  it("reads the largest sources by day", async () => {
    const cli = openCli(world.env, { page });
    const rows = await cli.rows("traffic --by day --and source --limit 3");
    expect(new Set(rows.map((row) => row.source))).toEqual(
      new Set(["ref0.example", "ref1.example", "ref2.example"]),
    );
    expect(rows).toHaveLength(90);
    // All of those with a name are read now, so there are no more of them.
    const countries = await cli.exec("traffic --by day --and country");
    expect(countries.failed).toBe(0);
    expect(countries.text).not.toContain("Raise --limit");
    expect(countries.text).toContain("counts on both days");
    // Few groups are read at once, and whole.
    const devices = await cli.rows("traffic --by day --and device");
    expect(new Set(devices.map((row) => row.day)).size).toBe(30);
  });

  it("does not need that for pages by views, in any order", async () => {
    for (const data of [
      byDay("pathname", ["views"]),
      byDay("pathname", ["views"], { by: ["page", "day"] }),
      { from: "traffic.views", by: ["day", "page"] },
    ]) {
      const { text, card } = await make({ data, steps: top });
      expect(text).not.toContain(ONLY);
      const group = data.by[0] === "page" ? "page" : "pathname";
      expect(rowsOf(card, group, "views")).toEqual(
        expected("pathname", "count(*)").sort(),
      );
    }
  });

  it("says what is missing, and compares", async () => {
    const other = await make({
      data: byDay("pathname", ["views"]),
      steps: [{ top: 5, other: true }],
    });
    expect(other.text).toContain(`${ONLY}, without the rest`);
    expect(other.text).toContain("On a dashboard the card keeps to these");
    expect(rowsOf(other.card, "pathname", "views")).toEqual(
      expected("pathname", "count(*)").sort(),
    );
    const compared = await make({
      data: byDay("pathname", ["views"]),
      steps: top,
      compare: true,
    });
    expect(compared.card?.reference).toHaveLength(1);
  });

  it("explains what it cannot read", async () => {
    const all = await make({ data: byDay("pathname", ["views"]) });
    expect(all).toMatchObject({ failed: true });
    expect(all.text).toContain('add the step {"top":5}');
    expect(all.text).not.toContain("query-cost-exceeded");
    const sources = await make({
      data: byDay("source", ["views"]),
      steps: top,
    });
    expect(sources.text).toContain('use "from":"sessions"');
    // A bounce cannot be told from the views of one page.
    const bounces = await make({
      data: byDay("pathname", ["views", "bounceRate"]),
      steps: top,
    });
    expect(bounces.text).toContain("too much to read");
    for (const [chart, from, by, range, message] of [
      ["heatmap", "traffic.views", "hour_of_week", "last_90_days", "31 days"],
      [
        "retention",
        "retention.cohorts",
        undefined,
        "2026-05-01..2026-12-27",
        "90 days",
      ],
    ])
      expect((await make({ chart, range, data: { from, by } })).text).toContain(
        message,
      );
  });
});

describe("pages over time as a table", () => {
  it("reads the largest pages by day", async () => {
    const cli = openCli(world.env, { page });
    const rows = await cli.rows("traffic --by day --and page --limit 5");
    const inSql = expected("pathname", "count(*)").map((row) => {
      const [time, name, value] = row.split(" ");
      const day = new Date(Number(time) + 8 * 3_600_000);
      return `${day.toISOString().slice(0, 10)} ${name} ${value}`;
    });
    expect(
      rows.map((row) => `${row.day} ${row.page} ${row.views}`).sort(),
    ).toEqual(inSql.sort());
    const turned = await cli.rows("traffic --by page --and day --limit 2");
    expect(new Set(turned.map((row) => row.page))).toEqual(
      new Set(["/p/0", "/p/1"]),
    );
    expect(turned).toHaveLength(60);
  });
});

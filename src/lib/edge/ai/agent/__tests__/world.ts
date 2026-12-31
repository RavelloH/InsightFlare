import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { AgentSite } from "@/lib/edge/ai/agent/access";
import { type CliPage, createCli } from "@/lib/edge/ai/agent/cli";
import type { CliResult } from "@/lib/edge/ai/agent/table";
import type { Env } from "@/lib/edge/types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const TIME_ZONE = "Asia/Shanghai";
/** A Sunday, 22:00 in Shanghai. */
export const NOW = Date.parse("2026-12-27T14:00:00Z");
/** Midnight of that day in Shanghai. */
export const TODAY = Date.parse("2026-12-26T16:00:00Z");

const site = (n: number, name: string, team = 1): AgentSite => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name,
  domain: `site${n}.example.com`,
  teamId: `10000000-0000-4000-8000-00000000000${team}`,
  teamName: `Team ${team}`,
  canManage: true,
});
export const SHOP = site(1, "Shop");
export const BLOG = site(2, "Blog");
export const OTHER = site(3, "Other", 2);
export const SITES = [SHOP, BLOG, OTHER];

/** Forty days of visits that are the same in every run. */
export function createWorld() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  const run = (sql: string, ...values: SQLInputValue[]) =>
    db.prepare(sql).run(...values);
  const insert = (table: string, row: Record<string, SQLInputValue>) =>
    run(
      `INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(
        row,
      )
        .map(() => "?")
        .join(",")})`,
      ...Object.values(row),
    );
  for (const id of ["owner", "member", "stranger"])
    insert("users", {
      id,
      email: `${id}@example.org`,
      username: id,
      name: id,
      system_role: "user",
    });
  for (const team of [SHOP, OTHER])
    insert("teams", {
      id: team.teamId,
      name: team.teamName,
      slug: team.teamName.replace(" ", "-"),
      owner_user_id: "owner",
    });
  SITES.forEach((x, i) => {
    insert("sites", {
      id: x.id,
      team_id: x.teamId,
      name: x.name,
      domain: x.domain,
      created_at: Math.floor((TODAY - 90 * DAY) / 1000),
    });
    run(
      "INSERT OR IGNORE INTO site_identities(site_pk, site_id) VALUES(?, ?)",
      i + 1,
      x.id,
    );
  });
  insert("team_members", {
    team_id: SHOP.teamId,
    user_id: "member",
    role: "member",
    site_ids_json: JSON.stringify([BLOG.id]),
  });
  run("INSERT INTO event_names(id, site_pk, name) VALUES(101, 1, 'add')");
  const define = (kind: string, name: string, version: number, body: object) =>
    insert("analysis_definitions", {
      id: `20000000-0000-4000-8000-00000000000${version}`,
      site_id: SHOP.id,
      kind,
      name,
      config_json: JSON.stringify({ filterDslVersion: 1, ...body }),
      config_version: version,
    });
  define("goal", "Added", 1, { filterDsl: 'event.name eq "add"' });
  define("funnel", "Buying", 2, {
    progressionScope: "session",
    conversionWindowMs: null,
    steps: [
      { id: "a", filterDsl: 'page.path eq "/tee"' },
      { id: "b", filterDsl: 'event.name eq "add"' },
    ],
  });

  insert("annotations", {
    id: "note",
    site_id: SHOP.id,
    occurred_at: TODAY - 2 * DAY + 9 * HOUR,
    title: "Release",
    description: "New | shop\npage",
  });
  const day = Math.floor(TODAY / DAY) + 1;
  insert("site_insights", {
    id: "change",
    site_id: SHOP.id,
    family: "traffic",
    direction: "up",
    status: "open",
    start_day: day - 3,
    last_day: day - 1,
    time_zone: TIME_ZONE,
    data_json: JSON.stringify({
      signals: [
        {
          metric: "source",
          name: "news.example",
          value: 90,
          expected: 10,
          window: "day",
          change: 8,
          strong: true,
          day: day - 3,
        },
      ],
      peak: 80,
      automated: true,
      weekly: false,
      rebased: false,
    }),
    created_at: 1,
    updated_at: 1,
  });

  let seed = 7;
  const next = (max: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % max;
  };
  const sources = ["google.com", "github.com", ""];
  const clients = [
    ["desktop", "Chrome", "Windows"],
    ["mobile", "Safari", "iOS"],
  ];
  const places = [
    ["CN", "AS", "zh-CN", "Zhejiang", "Hangzhou"],
    ["US", "NA", "en-US", "Oregon", "Portland"],
  ];
  let sessions = 0;
  let events = 0;
  const event = (
    name: number,
    at: number,
    visit: string,
    properties: object,
  ) => {
    const text = JSON.stringify(properties);
    insert("events", {
      site_pk: 1,
      event_id: `e${++events}`,
      event_name_id: name,
      occurred_at: at,
      received_at: at,
      source: name < 0 ? "server" : "browser",
      visit_id: visit,
      properties_json: text,
      node_count: Object.keys(properties).length + 1,
      payload_bytes: text.length,
    });
  };
  db.exec("BEGIN");
  for (let ago = 39; ago >= 0; ago--)
    for (let i = 0; i < SITES.length; i++)
      for (let s = next(4) + (i === 0 ? 4 : 1); s > 0; s--) {
        const at = TODAY - ago * DAY + next(21) * HOUR + next(3000) * 1000;
        const session = `s${++sessions}`;
        const campaign = i === 0 && ago < 10 && next(3) === 0;
        const source = campaign ? "" : sources[next(3)]!;
        const [device, browser, os] = clients[next(2)]!;
        const [country, continent, language, region, city] = places[next(2)]!;
        const visitor = `v${i}-${next(60)}`;
        const depth = 1 + next(3);
        for (let p = 0; p < depth; p++) {
          const visit = `${session}-${p}`;
          const start = at + p * 60_000;
          const stay = 5_000 + next(50) * 1000;
          insert("visits", {
            visit_id: visit,
            site_pk: i + 1,
            site_id: SITES[i]!.id,
            session_id: session,
            visitor_id: visitor,
            status: "complete",
            started_at: start,
            last_activity_at: start + stay,
            ended_at: start + stay,
            duration_ms: stay,
            pathname: ["/", "/tee", "/mug"][next(3)]!,
            title: "Page",
            hostname: SITES[i]!.domain,
            referrer_host: p ? "" : source,
            referrer_url: p || !source ? "" : `https://${source}/`,
            utm_source: campaign ? "newsletter" : "",
            utm_medium: campaign ? "email" : "",
            utm_campaign: campaign ? "winter" : "",
            country: country!,
            continent: continent!,
            language: language!,
            region: region!,
            city: city!,
            device_type: device!,
            browser: browser!,
            os: os!,
            perf_ttfb_ms: 100 + next(100),
            perf_fcp_ms: 500 + next(500),
            perf_lcp_ms: 1000 + next(2000),
            perf_cls: next(9) / 100,
            perf_inp_ms: 60 + next(100),
          });
          if (i === 0 && p === depth - 1 && next(3) === 0) {
            event(101, start + 1000, visit, {
              product: ["tee", "mug", "tee"][events % 3]!,
              price: 10 + (events % 5),
              gift: events % 2 === 0,
              code: `c${events}`,
              tags: ["new"],
            });
            if (next(2) === 0)
              event(-1, start + 2000, visit, {
                orderId: `o${sessions}`,
                amountMinor: 1000 + next(9) * 100,
                currency: "USD",
              });
          }
        }
      }
  db.exec("COMMIT");
  const env = {
    DB: createSqliteD1Database(db),
    SITE_SETTINGS_KV: { get: async () => null },
    DAILY_SALT_SECRET: "test",
    MAIN_SECRET: "test",
  } as unknown as Env;
  return { db, env };
}

/** Results by number, as a conversation keeps them. */
export function memoryResults() {
  const kept = new Map<string, CliResult>();
  return {
    get: (id: string) => kept.get(id),
    ids: () => [...kept.keys()],
    add(result: CliResult) {
      const id = `r${kept.size + 1}`;
      kept.set(id, result);
      return id;
    },
  };
}

export const LAST_7_DAYS: CliPage = {
  siteId: SHOP.id,
  from: TODAY - 6 * DAY,
  to: TODAY + DAY,
};

export function openCli(
  env: Env,
  {
    sites = SITES,
    details = false,
    page = LAST_7_DAYS,
    signal = new AbortController().signal,
  }: {
    sites?: readonly AgentSite[];
    details?: boolean;
    page?: CliPage;
    signal?: AbortSignal;
  } = {},
) {
  const results = memoryResults();
  const cli = createCli({
    env,
    userId: "owner",
    sites,
    details,
    page,
    timeZone: TIME_ZONE,
    now: NOW,
    signal,
    results,
  });
  return {
    results,
    exec: cli.exec,
    /** The rows of one command as objects. */
    async rows(command: string) {
      const { text, failed } = await cli.exec(command);
      if (failed) throw new Error(text);
      const result = results.get(results.ids().at(-1)!)!;
      return result.rows.map((row) =>
        Object.fromEntries(result.columns.map(({ name }, i) => [name, row[i]])),
      );
    },
  };
}

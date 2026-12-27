import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AI_RULE_FEATURE } from "@/lib/ai/rule-description";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { describeRule } from "@/lib/edge/ai/describe-rule";
import {
  type KnownNames,
  mergeKnownNames,
  readKnownNames,
  readSitesOfTeam,
} from "@/lib/edge/ai/known-names";
import { checkRuleAnswer, parseRuleAnswer } from "@/lib/edge/ai/rule-answer";
import {
  askWorkersAi,
  isAiUsable,
  readAiConfig,
} from "@/lib/edge/ai/workers-ai";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/edge/ai/workers-ai", () => ({
  askWorkersAi: vi.fn(),
  isAiUsable: vi.fn(),
  readAiConfig: vi.fn(),
}));

const SITES = [
  { id: "a", name: "Blog", domain: "blog.example" },
  { id: "b", name: "Docs", domain: "docs.example" },
  { id: "c", name: "App", domain: "" },
];
const NONE = mergeKnownNames([]);
const KNOWN: KnownNames = {
  ...NONE,
  page: ["/", "/pricing", "/docs/start"],
  source: ["www.google.com", "google.com", "reddit.com"],
  city: ["Berlin"],
  browser: ["Mobile Safari"],
  campaign: ["Spring_Sale"],
  events: ["custom:signup", "system:@purchase"],
};

const check = (
  sentence: string,
  answer: Record<string, unknown>,
  known = KNOWN,
) =>
  checkRuleAnswer(
    sentence,
    parseRuleAnswer(JSON.stringify(answer))!,
    SITES,
    new Map([["b", { ...NONE, source: ["only-docs.example"] }]]),
    known,
  );
const condition = (values: Record<string, unknown> = {}) => ({
  metric: "visitors",
  operator: ">",
  window: "24h",
  value: 100,
  ...values,
});
const conditionsOf = (rule: ReturnType<typeof check>) => {
  if (rule.settings?.type !== "threshold" && rule.settings?.type !== "change")
    throw new Error("no conditions");
  return rule.settings.conditions;
};
/** The filter of one condition that has these filters. */
const filtered = (...filters: unknown[]) => {
  const rule = check("over 100", {
    rule: "threshold",
    conditions: [condition({ filters })],
  });
  return { ...rule, dsl: conditionsOf(rule)[0]!.filterDsl };
};

describe("the answer of the model", () => {
  it("is read even with text around it, or not at all", () => {
    expect(parseRuleAnswer('```json\n{"rule":"none"}\n```')).toMatchObject({
      rule: "none",
    });
    for (const bad of [
      "I cannot do that",
      "{broken}",
      '{"rule":"other"}',
      '{"rule":"threshold"}',
      '{"rule":"change","conditions":[]}',
      '{"rule":"threshold","conditions":[{"metric":"revenue"}]}',
    ])
      expect(parseRuleAnswer(bad), bad).toBeNull();
  });

  it("becomes conditions of a rule", () => {
    const rule = check("Blog: visitors 30% down and 5 signups in 2 days", {
      rule: "change",
      site: 1,
      match: "all",
      conditions: [
        condition({
          operator: "<=",
          value: 30,
          compare: "week_ago",
          unit: "percent",
        }),
        condition({
          metric: "events",
          event: "Signup",
          window: "2d",
          value: 5,
          unit: "count",
        }),
      ],
      missing: ["  why  ", ""],
    });
    expect(rule).toEqual({
      settings: {
        type: "change",
        combinator: "all",
        conditions: [
          {
            metric: "visitors",
            eventKey: "",
            filterDsl: "",
            window: "last_24h",
            compare: "same_period_last_week",
            changeMode: "percent",
            operator: "<=",
            // A fall is a negative change.
            value: -30,
          },
          {
            metric: "events",
            eventKey: "custom:signup",
            filterDsl: "",
            window: "last_48h",
            compare: "previous_period",
            changeMode: "absolute",
            operator: ">",
            value: 5,
          },
        ],
      },
      siteId: "a",
      unsupported: null,
      cautions: [],
      missing: ["why"],
      unseen: [],
    });
  });

  it("keeps to windows and comparisons that rules have", () => {
    const windowOf = (window: unknown, compare = "previous") => {
      const [first] = conditionsOf(
        check("up 10%", {
          rule: "change",
          conditions: [condition({ window, compare })],
        }),
      );
      return [first!.window, first!.compare];
    };
    expect(windowOf("yesterday")[0]).toBe("yesterday");
    expect(windowOf("last_week")[0]).toBe("previous_week");
    expect(windowOf("last_month")[0]).toBe("previous_month");
    expect(windowOf("90d")[0]).toBe("last_744h");
    expect(windowOf("soon")[0]).toBe("last_24h");
    // The week before a week is its previous period.
    expect(windowOf("7d", "week_ago")).toEqual([
      "last_168h",
      "previous_period",
    ]);
  });

  it("leaves numbers empty that the sentence does not have", () => {
    const valueOf = (sentence: string) =>
      conditionsOf(
        check(sentence, { rule: "threshold", conditions: [condition()] }),
      )[0]!.value;
    expect(valueOf("too many visitors")).toBeNull();
    expect(valueOf("too many views of /canteen or /top10")).toBeNull();
    expect(valueOf("alert for /product?variant=42 views")).toBeNull();
    for (const sentence of [
      "over 100",
      "超过一百",
      "fourteen",
      "one hundred",
      "１００超",
      "/pricingの閲覧数が100を超えたら通知",
      "/pricing?variant=42の閲覧数が100を超えたら通知",
    ])
      expect(valueOf(sentence)).toBe(100);
    expect(
      check("nothing comes in", { rule: "no_data", hours: 5 }),
    ).toMatchObject({ settings: { type: "health", hours: null } });
    expect(check("two days", { rule: "no_data", hours: 48 })).toMatchObject({
      settings: { hours: 48 },
    });
    expect(
      check("every 500", { rule: "milestone", metric: "views", step: 500 }),
    ).toMatchObject({
      settings: { type: "milestone", metric: "views", step: 500 },
    });
    expect(check("every 0", { rule: "milestone", step: 0 })).toMatchObject({
      settings: { metric: "visitors", step: null },
    });
  });

  it("becomes reports and insights", () => {
    const settings = (answer: Record<string, unknown>) =>
      check("send it", answer).settings;
    expect(
      settings({
        rule: "report",
        frequency: "weekly",
        day: "Friday",
        time: "9:45",
      }),
    ).toEqual({
      type: "report",
      reportType: "weekly",
      time: "09:30",
      dayOfWeek: 5,
      dayOfMonth: null,
    });
    expect(
      settings({ rule: "report", frequency: "monthly", day: 3, time: "25:00" }),
    ).toMatchObject({ dayOfWeek: null, dayOfMonth: 3, time: null });
    expect(settings({ rule: "report", frequency: "monthly", day: 31 })).toEqual(
      expect.objectContaining({ dayOfMonth: null }),
    );
    expect(settings({ rule: "report" })).toMatchObject({ reportType: "daily" });
    expect(
      settings({ rule: "insight", important: true, time: "08:10" }),
    ).toEqual({ type: "insight", importantOnly: true, time: "08:00" });
    expect(settings({ rule: "none" })).toBeNull();
  });

  it("writes filters with the names that the data has", () => {
    const both = filtered(
      { field: "source", op: "is", values: ["Google.com"] },
      { field: "country", op: "is_not", values: ["us", "Germany"] },
      { field: "page", op: "starts_with", values: ["/docs", "/pric"] },
    );
    expect(both.dsl).toBe(
      'referrer.domain in ["www.google.com","google.com"] AND ' +
        'geo.country notIn ["US"] AND ' +
        '(page.path startsWith "/docs" OR page.path startsWith "/pric")',
    );
    expect(both).toMatchObject({ unseen: [], missing: [] });
    expect(
      filtered(
        { field: "campaign", op: "is", values: "spring_sale" },
        { field: "browser", op: "contains", values: ["safari"] },
      ).dsl,
    ).toBe(
      'utm.campaign in ["Spring_Sale"] AND (client.browser contains "Safari")',
    );
  });

  it("tells names apart that differ in capital letters", () => {
    const known = {
      ...KNOWN,
      page: ["/Pricing", "/pricing"],
      events: ["custom:Signup", "custom:signup"],
    };
    const [first] = conditionsOf(
      check(
        "over 5",
        {
          rule: "threshold",
          conditions: [
            condition({
              metric: "events",
              event: "signup",
              filters: [{ field: "page", op: "is", values: ["/pricing"] }],
            }),
          ],
        },
        known,
      ),
    );
    expect(first).toMatchObject({
      eventKey: "custom:signup",
      filterDsl: 'page.path in ["/pricing"]',
    });
  });

  it("points out names that the data does not have", () => {
    const rule = check('5 "refund" events', {
      rule: "threshold",
      conditions: [
        condition({
          metric: "events",
          event: "refund",
          filters: [{ field: "city", op: "is", values: ["Atlantis"] }],
        }),
      ],
    });
    expect(conditionsOf(rule)[0]).toMatchObject({
      eventKey: "custom:refund",
      filterDsl: 'geo.city in ["Atlantis"]',
    });
    expect(rule.unseen).toEqual(["refund", "Atlantis"]);
    const [builtIn] = conditionsOf(
      check(
        "5 purchases",
        {
          rule: "threshold",
          conditions: [condition({ metric: "events", event: "@purchase" })],
        },
        NONE,
      ),
    );
    expect(builtIn!.eventKey).toBe("system:@purchase");
  });

  it("says which filters it could not use", () => {
    const rule = filtered(
      { field: "channel", op: "is", values: ["television"] },
      { field: "device", op: "is", values: ["Mobile"] },
    );
    expect(rule.dsl).toBe('client.deviceType in ["mobile"]');
    expect(rule.missing).toEqual(["channel: television"]);
  });

  it("joins conditions with or only when the sentence does", () => {
    const joined = (sentence: string) =>
      check(sentence, {
        rule: "threshold",
        match: "any",
        conditions: [condition(), condition()],
      }).settings;
    expect(joined("100 and 100")).toMatchObject({ combinator: "all" });
    expect(joined("100 or 100")).toMatchObject({ combinator: "any" });
    expect(joined("超过 100 或者 100")).toMatchObject({ combinator: "any" });
  });

  it("does not take a path for a site", () => {
    const siteOf = (sentence: string, site: number) =>
      check(sentence, {
        rule: "threshold",
        site,
        conditions: [condition()],
      }).siteId;
    expect(siteOf("/docs 下的访客超过 100", 2)).toBeNull();
    expect(siteOf("/docs on Docs over 100", 2)).toBe("b");
    expect(siteOf("Alert on /docs?ref=Docs over 100", 2)).toBeNull();
    expect(siteOf("文档站超过 100", 2)).toBe("b");
    expect(siteOf("over 100", 9)).toBeNull();
    expect(siteOf("App over 100", 3)).toBe("c");
    // Names of that site are the ones that count.
    const rule = check("Docs over 100", {
      rule: "threshold",
      site: 2,
      conditions: [
        condition({
          filters: [{ field: "source", op: "is", values: ["reddit.com"] }],
        }),
      ],
    });
    expect(rule.unseen).toEqual(["reddit.com"]);
  });

  it("does not turn what rules cannot do into something else", () => {
    const answer = { rule: "threshold", conditions: [condition()] };
    const topicOf = (sentence: string, known = KNOWN) => {
      const rule = check(sentence, answer, known);
      expect(rule.settings === null, sentence).toBe(rule.unsupported !== null);
      return rule.unsupported;
    };
    expect(topicOf("漏斗转化率低于 3% 时提醒")).toBe("funnel");
    expect(topicOf("コンバージョン率が 2% 未満")).toBe("funnel");
    expect(topicOf("Revenue below 1000")).toBe("revenue");
    expect(topicOf("某个访客先看了定价页又注册 1 次")).toBe("steps");
    expect(topicOf("1 visitor who saw pricing and then signed up")).toBe(
      "steps",
    );
    expect(topicOf("over 100 visitors and then tell me")).toBeNull();
    expect(topicOf("超过 100 就先通知我")).toBeNull();
    expect(
      topicOf("conversion events over 100", {
        ...KNOWN,
        events: ["custom:conversion"],
      }),
    ).toBeNull();
    expect(
      topicOf("conversion rate below 3%", {
        ...KNOWN,
        events: ["custom:conversion"],
      }),
    ).toBe("funnel");
    expect(check("weekly revenue", { rule: "report" }).settings).toBeNull();
    // Insights look at the conversion rates of goals, but not at revenue.
    expect(
      check("unusual conversion rates", { rule: "insight" }).unsupported,
    ).toBeNull();
    for (const [sentence, topic] of [
      ["unusual conversion rates and revenue", "revenue"],
      ["unusual funnel behaviour", "funnel"],
    ] as const)
      expect(check(sentence, { rule: "insight" })).toMatchObject({
        settings: null,
        unsupported: topic,
      });
  });

  it("warns about what it leaves out", () => {
    const cautionsOf = (sentence: string) =>
      check(sentence, { rule: "insight" }).cautions;
    expect(cautionsOf("超过 100 就发到企业微信")).toEqual(["delivery"]);
    expect(cautionsOf("Post to Slack when it is over 100")).toEqual([
      "delivery",
    ]);
    expect(cautionsOf("100人を超えたらSlackに送って")).toEqual(["delivery"]);
    expect(cautionsOf("新访客少于 10 个")).toEqual(["visitorKind"]);
    expect(cautionsOf("Visitors from slack.com over 100")).toEqual([]);
    expect(cautionsOf("来自微信的访客超过 100 就通知我")).toEqual([]);
    const report = (answer: object) =>
      check("send it", { rule: "report", ...answer }).cautions;
    expect(report({ frequency: "yearly" })).toEqual(["reportDate"]);
    expect(report({ frequency: "quarterly" })).toEqual(["reportDate"]);
    expect(report({ frequency: "monthly", day: 31 })).toEqual(["reportDate"]);
    expect(report({ frequency: "monthly", day: 3 })).toEqual([]);
    expect(report({ frequency: "monthly" })).toEqual(["reportDate"]);
    expect(report({ frequency: "weekly" })).toEqual([]);
  });
});

describe("asking the model", () => {
  let db: DatabaseSync;
  let env: Env;
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(readAiConfig).mockResolvedValue({ model: "m" } as never);
    vi.mocked(isAiUsable).mockReturnValue(true);
    db = new DatabaseSync(":memory:");
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`
      INSERT INTO users (id, username, email, system_role)
        VALUES ('u', 'u', 'u@example.test', 'user');
      INSERT INTO teams (id, name, slug, owner_user_id) VALUES
        ('team', 'Team', 'team', 'u'), ('other', 'Other', 'other', 'u');
      INSERT INTO sites (id, team_id, name, domain, created_at) VALUES
        ('b', 'team', 'Docs', 'docs.example', 2),
        ('a', 'team', 'Blog', 'blog.example', 1),
        ('x', 'other', 'X', 'x.example', 1);
      INSERT OR IGNORE INTO site_identities (site_pk, site_id)
        VALUES (1, 'a'), (2, 'b'), (3, 'x');
      INSERT INTO event_names (id, site_pk, name) VALUES
        (1, 1, 'signup'), (2, 1, 'never_sent'), (3, 3, 'foreign');
    `);
    const visit = db.prepare(`INSERT INTO visits
        (visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
         last_activity_at, pathname, hostname, referrer_host, city)
      VALUES (?, ?, ?, 'v', 's', 'finalized', ?, ?, ?, 'h', ?, ' ')`);
    [
      ["a", 1, "/", "reddit.com"],
      ["a", 1, "/pricing", "bing.com"],
      ["a", 1, "/pricing", ""],
      ["b", 2, "/api", "bing.com"],
      ["x", 3, "/secret", "foreign.example"],
    ].forEach(([site, pk, page, referrer], index) =>
      visit.run(`v${index}`, site!, pk!, index, index, page!, referrer!),
    );
    const event = db.prepare(`INSERT INTO events
        (site_pk, event_id, event_name_id, occurred_at, received_at, source,
         properties_json, node_count, payload_bytes)
      VALUES (1, ?, ?, 1, 1, 'server', ?, 4, 60)`);
    event.run("e1", 1, "{}");
    event.run(
      "e2",
      -1,
      JSON.stringify({ orderId: "o", amountMinor: 1, currency: "EUR" }),
    );
    env = { DB: createSqliteD1Database(db) } as unknown as Env;
  });
  afterEach(() => db.close());

  it("reads the names of the sites of the team", async () => {
    const sites = await readSitesOfTeam(env, "team");
    expect(sites.map(({ id }) => id)).toEqual(["a", "b"]);
    const names = await readKnownNames(env, "team", sites);
    expect(names.get("a")).toMatchObject({
      page: ["/pricing", "/"],
      source: expect.arrayContaining(["reddit.com", "bing.com"]),
      city: [],
    });
    expect([...names.get("a")!.events].sort()).toEqual([
      "custom:signup",
      "system:@purchase",
    ]);
    expect(names.get("b")).toMatchObject({ page: ["/api"], events: [] });
    expect(mergeKnownNames([...names.values()]).page).toEqual([
      "/pricing",
      "/api",
      "/",
    ]);
    expect(await readKnownNames(env, "team", [])).toEqual(new Map());
    // The site belongs to another team by now.
    const moved = (await readKnownNames(env, "other", sites)).get("a")!;
    expect([...moved.page, ...moved.events]).toEqual([]);
  });

  const input = {
    locale: "ja",
    sentence: "Docs: over 100 visitors from Bing",
  } as const;
  const good = JSON.stringify({
    rule: "threshold",
    site: 1,
    conditions: [
      condition({
        filters: [{ field: "source", op: "is", values: ["bing.com"] }],
      }),
    ],
  });
  const ask = async () =>
    describeRule(env, "u", input, "team", await readSitesOfTeam(env, "team"));

  it("sends the sentence, sites and names, and checks the answer", async () => {
    vi.mocked(askWorkersAi).mockResolvedValue({ ok: true, text: good });
    expect(await ask()).toMatchObject({
      status: "ok",
      rule: { siteId: "b", unseen: [], settings: { type: "threshold" } },
    });
    const [, , request] = vi.mocked(askWorkersAi).mock.calls[0]!;
    expect(request).toMatchObject({
      userId: "u",
      feature: AI_RULE_FEATURE,
      json: true,
    });
    const sent = JSON.parse(request.messages[1]!.content);
    expect(sent).toMatchObject({
      // The one that the sentence names comes first.
      sites: ["1. Docs (docs.example)", "2. Blog (blog.example)"],
      known: { events: expect.arrayContaining(["signup", "@purchase"]) },
      language: "Japanese",
      sentence: input.sentence,
    });
    expect(sent.known.cities).toBeUndefined();
    expect(request.messages[1]!.content).not.toMatch(/foreign|secret|never/u);
  });

  it("reads nothing while AI is off", async () => {
    vi.mocked(isAiUsable).mockReturnValue(false);
    const prepare = vi.spyOn(env.DB, "prepare");
    const sites = [{ id: "a", name: "Blog", domain: "blog.example" }];
    expect(await describeRule(env, "u", input, "team", sites)).toEqual({
      status: "error",
      reason: "disabled",
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(askWorkersAi).not.toHaveBeenCalled();
  });

  it("asks once more when the answer cannot be read", async () => {
    vi.mocked(askWorkersAi)
      .mockResolvedValueOnce({ ok: true, text: "Sure!" })
      .mockResolvedValueOnce({ ok: true, text: good });
    expect(await ask()).toMatchObject({ status: "ok" });
    expect(vi.mocked(askWorkersAi).mock.calls[1]![2].messages).toHaveLength(4);

    vi.mocked(askWorkersAi).mockReset();
    vi.mocked(askWorkersAi).mockResolvedValue({ ok: true, text: "Sure!" });
    expect(await ask()).toEqual({ status: "error", reason: "unreliable" });
    expect(askWorkersAi).toHaveBeenCalledTimes(2);

    vi.mocked(askWorkersAi).mockResolvedValue({
      ok: false,
      reason: "user_limit",
    });
    expect(await ask()).toEqual({ status: "error", reason: "user_limit" });
  });
});

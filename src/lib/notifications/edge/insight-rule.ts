import {
  aggregate,
  and,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  gte,
  isNotNull,
  jsonExtractText,
  max,
  neq,
  param,
  project,
  scan,
  schema,
} from "@/lib/db";
import {
  type InsightChangeToTell,
  readFollowedInsightSettings,
  readInsightChangeIdBefore,
  readInsightChangesToTell,
  readInsightGoalNames,
  readLastInsightChangeId,
} from "@/lib/edge/insights/insight-store";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { dueInsightDay } from "@/lib/insights/calendar";
import { causeOfSignal } from "@/lib/insights/cause";
import type { InsightSignal } from "@/lib/insights/detect";
import type { InsightRecord, InsightSeries } from "@/lib/insights/lifecycle";
import {
  insightConditionFamilies,
  insightConditionKinds,
  insightLiveKinds,
  type InsightRuleCondition,
  readInsightCondition,
} from "@/lib/notifications/insight-condition";
import {
  insightMessageDraft,
  type InsightNotificationItem,
} from "@/lib/notifications/insight-message";

import type { NotificationRuleEvaluationResult } from "./evaluator";
import type { NotificationRule } from "./rule-store";

type DatabaseEnv = Pick<Env, "DB">;

/** The others follow with the next check. */
const MAX_CHANGES = 300;
const HALF_HOUR = 30 * 60;
/** Analyses that are late are waited for this long. */
const MAX_WAIT = 3 * 60 * 60;
/** A wait that was given up, for example with a new schedule, is forgotten. */
const STALE_WAIT = 2 * MAX_WAIT;

interface InsightRuleState {
  /** The last change that was looked at. */
  readonly cursor: number;
  /** When a message should have been sent that still waits for analyses. */
  readonly waitingSince?: number;
}

/** A rule tells about what happens from now on, not about the past. */
export async function initialInsightRuleState(
  env: DatabaseEnv,
): Promise<Record<string, unknown>> {
  return {
    insight: {
      cursor: await readLastInsightChangeId(env),
    } satisfies InsightRuleState,
  };
}

function stateOf(rule: NotificationRule): InsightRuleState | null {
  const state = rule.state.insight as Partial<InsightRuleState> | undefined;
  return typeof state?.cursor === "number" ? (state as InsightRuleState) : null;
}

/** Whether a site has not been analyzed yet although it was time to. */
async function isAnalysisLate(
  env: DatabaseEnv,
  rule: NotificationRule,
  now: number,
): Promise<boolean> {
  const settings = await readFollowedInsightSettings(env, rule);
  return settings.some(
    ({ timeZone, runSlot, lastDay }) =>
      lastDay < dueInsightDay(now * 1000, timeZone, runSlot),
  );
}

/** Longer than the longest change that is looked for, with some days before. */
const SERIES_DAYS = 36;

/** The days before a change and the change itself, but not all of the past. */
function recentSeries({ first, values }: InsightSeries): InsightSeries {
  const skipped = Math.max(0, values.length - SERIES_DAYS);
  return { first: first + skipped, values: values.slice(skipped) };
}

/** Several changes of one insight are one item. */
async function itemsOf(
  env: DatabaseEnv,
  rows: readonly InsightChangeToTell[],
): Promise<InsightNotificationItem[]> {
  const items = new Map<string, InsightNotificationItem>();
  for (const row of rows) {
    const { signals, automated, series, live, cause } = JSON.parse(
      row.data,
    ) as Pick<
      InsightRecord,
      "signals" | "automated" | "series" | "live" | "cause"
    >;
    const known = items.get(row.insightId);
    const lead = row.lead
      ? (JSON.parse(row.lead) as InsightSignal)
      : (known?.signal ?? signals[0]!);
    // The last hours have a course and a source of their own. A message that is
    // sent late tells what was seen last, with numbers from the same time.
    const isLive = lead.window === "hours";
    const signal = isLive ? (live?.signal ?? lead) : lead;
    const source = isLive ? live?.source : undefined;
    // The days are those of the first signal, which can be another one.
    const isCounted =
      !isLive &&
      signal.metric === signals[0]!.metric &&
      signal.name === signals[0]!.name;
    // A cause belongs to the numbers of the strongest day, not to other ones.
    const explained =
      isCounted && signal.value === signals[0]!.value
        ? causeOfSignal(cause, signal)
        : undefined;
    items.set(row.insightId, {
      changeId: row.id,
      insightId: row.insightId,
      siteId: row.siteId,
      site: row.site,
      // Something new that has grown since is still new to the reader.
      kind:
        row.kind === "recovered" || row.kind === "ended"
          ? row.kind
          : (known?.kind ?? row.kind),
      family: row.family,
      direction: row.direction,
      important: row.important === 1,
      automated,
      startDay: row.startDay,
      lastDay: row.lastDay,
      signal,
      ...(series && isCounted ? { series: recentSeries(series) } : {}),
      ...(isLive && live?.hourly
        ? { hourly: { ...live.hourly, timeZone: row.timeZone } }
        : {}),
      ...(source === undefined ? {} : { source }),
      ...(explained ? { cause: explained } : {}),
    });
  }
  const found = [...items.values()];
  const goals = await readInsightGoalNames(
    env,
    [...new Set(found.map(({ siteId }) => siteId))],
    found.map(({ signal }) => ({ signals: [{ ...signal, day: 0 }] })),
  );
  return found.map((item) => {
    const goal =
      item.signal.metric === "goal" ? goals[item.signal.name] : undefined;
    return goal === undefined ? item : { ...item, goal };
  });
}

const scopeOf = (rule: NotificationRule, condition: InsightRuleCondition) => ({
  scope: rule,
  families: insightConditionFamilies(condition),
  direction: condition.direction === "both" ? null : condition.direction,
  importantOnly: condition.importantOnly,
  limit: MAX_CHANGES,
});

/** What was not sent within this time is no longer news. */
const LIVE_SECONDS = 2 * 60 * 60;
/** The analysis of the day follows within this time. */
const LIVE_RECEIPT_SECONDS = 3 * 24 * 60 * 60;

export interface LiveInsightsWindow {
  readonly since: number;
  readonly after: number;
  readonly upTo: number;
}

export interface LiveInsightEntry {
  readonly rule: NotificationRule;
  readonly items: InsightNotificationItem[];
  readonly liveUpTo: number;
  /** Messages since then tell who has heard of it already. */
  readonly since: number;
}

/** Shared recent-change window for live insight notifications. */
export async function readLiveInsightsWindow(
  env: DatabaseEnv,
  now: number,
): Promise<LiveInsightsWindow | null> {
  const since = now - LIVE_SECONDS;
  const recent = await readInsightChangeIdBefore(env, since * 1000);
  if (!recent) return null;
  return { since, ...recent };
}

/** Reads live insights for a single rule within a pre-fetched window. */
export async function readLiveInsightsForRule(
  env: DatabaseEnv,
  rule: NotificationRule,
  window: LiveInsightsWindow,
): Promise<LiveInsightEntry | null> {
  const condition = readInsightCondition(rule.condition);
  const kinds = condition ? insightLiveKinds(condition) : [];
  if (!condition || kinds.length === 0) return null;
  const rows = await readInsightChangesToTell(env, {
    ...scopeOf(rule, condition),
    after: window.after,
    upTo: window.upTo,
    kinds,
  });
  const items = await itemsOf(
    env,
    rows.filter(({ createdAt }) => createdAt >= rule.createdAt * 1000),
  );
  if (items.length === 0) return null;
  return { rule, items, liveUpTo: rows.at(-1)!.id, since: window.since };
}

/**
 * What is sent at once, without regard to the schedule of the rule. A rule
 * keeps no record of it: who has heard of what is in the messages.
 */
export async function readLiveInsights(
  env: DatabaseEnv,
  rules: readonly NotificationRule[],
  now: number,
): Promise<LiveInsightEntry[]> {
  const window = await readLiveInsightsWindow(env, now);
  if (!window) return [];
  const found: LiveInsightEntry[] = [];
  for (const rule of rules) {
    const entry = await readLiveInsightsForRule(env, rule, window);
    if (entry) found.push(entry);
  }
  return found;
}

/** When an insight was last told while it happened, in seconds. */
function toldAtOf(data: string): number {
  const { live } = JSON.parse(data) as Pick<InsightRecord, "live">;
  return live?.toldAt ? Math.floor(live.toldAt / 1000) : Infinity;
}

export async function evaluateInsightRule(
  env: DatabaseEnv,
  rule: NotificationRule,
  now: number,
  /** A message at a fixed time waits for analyses that are late. */
  isScheduled: boolean,
): Promise<NotificationRuleEvaluationResult> {
  const condition = readInsightCondition(rule.condition);
  if (!condition) return { status: "skipped", reason: "invalid_insight" };
  const state = stateOf(rule);
  const stateWith = (insight: InsightRuleState) => ({ ...rule.state, insight });
  if (!state)
    return {
      status: "checked",
      triggered: false,
      summary: "Insights are followed from now on.",
      state: stateWith({ cursor: await readLastInsightChangeId(env) }),
    };

  if (isScheduled && rule.schedule.kind !== "interval") {
    const { cursor, waitingSince } = state;
    const since =
      waitingSince !== undefined && now - waitingSince < STALE_WAIT
        ? waitingSince
        : now;
    if (now - since < MAX_WAIT && (await isAnalysisLate(env, rule, now)))
      return {
        status: "checked",
        triggered: false,
        summary: "Waiting for the analysis of the last day.",
        state: stateWith({ cursor, waitingSince: since }),
        retryAt: (Math.floor(now / HALF_HOUR) + 1) * HALF_HOUR,
      };
  }

  // Not before it is known that nothing is missing, or it would be left out.
  const last = await readLastInsightChangeId(env);
  const rows = await readInsightChangesToTell(env, {
    ...scopeOf(rule, condition),
    after: state.cursor,
    upTo: last,
    kinds: insightConditionKinds(condition),
  });
  const upTo =
    rows.length === MAX_CHANGES
      ? rows.at(-1)!.id
      : Math.max(state.cursor, last);
  const items = await itemsOf(env, rows);
  const message = insightMessageDraft(rule, items, { upTo });
  const toldLive = new Map<string, number>();
  if (insightLiveKinds(condition).length > 0)
    for (const { insightId, live, data } of rows)
      toldLive.set(
        insightId,
        // One change that was not told is enough to tell about the insight.
        Math.max(
          toldLive.get(insightId) ?? 0,
          live ? toldAtOf(data) : Infinity,
        ),
      );
  return message
    ? {
        status: "triggered",
        message,
        state: stateWith({ cursor: upTo }),
        data: { insights: items.length, upTo },
        insights: { items, upTo, toldLive },
      }
    : {
        status: "checked",
        triggered: false,
        summary: "No new insights.",
        state: stateWith({ cursor: upTo }),
      };
}

function messageRows() {
  const messages = scan(schema.notification_messages);
  return project(messages, {
    id: messages.columns.id,
    receiverId: messages.columns.user_id,
    ruleId: messages.columns.rule_id,
    type: messages.columns.type,
    createdAt: messages.columns.created_at,
    dataJson: messages.columns.data_json,
  });
}

/** Where a receiver of a rule finds what it was told before. */
function toldRows(
  receiver: "user" | "channel",
): ReturnType<typeof messageRows> {
  if (receiver === "user") return messageRows();
  const deliveries = scan(schema.notification_deliveries);
  // The same columns from another table.
  return project(deliveries, {
    id: deliveries.columns.id,
    receiverId: deliveries.columns.channel_id,
    ruleId: deliveries.columns.rule_id,
    type: deliveries.columns.type,
    createdAt: deliveries.columns.created_at,
    dataJson: deliveries.columns.data_json,
  }) as unknown as ReturnType<typeof messageRows>;
}

/**
 * The last change that each receiver has heard about from this rule since its
 * last complete run. A run that broke off is done again, but nobody should get
 * the same message twice.
 */
async function readToldInsights(
  env: DatabaseEnv,
  rule: NotificationRule,
  receiver: "user" | "channel",
  /** For what is sent at once: the time from which on changes were sent. */
  liveSince?: number,
  /** Exact in-flight message ID being resumed, not yet proof of completed delivery. */
  excludeMessageId?: string,
): Promise<ReadonlyMap<string, number>> {
  const rows = toldRows(receiver);
  const recent = filter(
    rows,
    and(
      eq(rows.columns.ruleId, param(rule.id)),
      eq(rows.columns.type, param("insight")),
      gte(
        rows.columns.createdAt,
        param(liveSince ?? rule.lastTriggeredAt ?? 0),
      ),
      ...(excludeMessageId
        ? [neq(rows.columns.id, param(excludeMessageId))]
        : []),
    ),
  );
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      aggregate(recent, {
        groupBy: { receiverId: recent.columns.receiverId },
        aggregates: {
          upTo: max(
            jsonExtractText(
              recent.columns.dataJson,
              param(liveSince === undefined ? "$.upTo" : "$.liveUpTo"),
            ),
          ),
        },
      }),
      { tag: "notifications.insights.told" },
    ),
  );
  return new Map(
    results.map(({ receiverId, upTo }) => [receiverId, Number(upTo)]),
  );
}

/** When each receiver was last told about insights while they happened. */
async function readLiveReceipts(
  env: DatabaseEnv,
  rule: NotificationRule,
  receiver: "user" | "channel",
  now: number,
): Promise<ReadonlyMap<string, ReadonlyMap<string, number>>> {
  const rows = toldRows(receiver);
  const recent = filter(
    rows,
    and(
      eq(rows.columns.ruleId, param(rule.id)),
      eq(rows.columns.type, param("insight")),
      gte(rows.columns.createdAt, param(now - LIVE_RECEIPT_SECONDS)),
      isNotNull(jsonExtractText(rows.columns.dataJson, param("$.liveUpTo"))),
    ),
  );
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      project(recent, {
        receiverId: recent.columns.receiverId,
        createdAt: recent.columns.createdAt,
        insights: jsonExtractText(recent.columns.dataJson, param("$.insights")),
      }),
      { tag: "notifications.insights.live_receipts" },
    ),
  );
  const receipts = new Map<string, Map<string, number>>();
  for (const { receiverId, createdAt, insights } of results) {
    const told = receipts.get(receiverId) ?? new Map<string, number>();
    receipts.set(receiverId, told);
    for (const { insightId } of JSON.parse(
      insights ?? "[]",
    ) as InsightNotificationItem[])
      if (insightId)
        told.set(insightId, Math.max(createdAt, told.get(insightId) ?? 0));
  }
  return receipts;
}

/** What of the insights of a run a receiver has not heard of yet. */
export async function readUnheardInsights(
  env: DatabaseEnv,
  rule: NotificationRule,
  insights: NonNullable<
    Extract<
      NotificationRuleEvaluationResult,
      { status: "triggered" }
    >["insights"]
  >,
  receiver: "user" | "channel",
  /** Exact in-flight message ID being resumed, not yet proof of completed delivery. */
  excludeMessageId?: string,
): Promise<(receiverId: string) => InsightNotificationItem[]> {
  const isLive = "liveUpTo" in insights;
  const told = await readToldInsights(
    env,
    rule,
    receiver,
    isLive ? insights.since : undefined,
    excludeMessageId,
  );
  const toldLive = isLive ? null : insights.toldLive;
  const receipts =
    toldLive && toldLive.size > 0
      ? await readLiveReceipts(env, rule, receiver, Math.floor(appNow() / 1000))
      : null;
  return (receiverId) =>
    insights.items.filter(
      ({ changeId, insightId = "" }) =>
        changeId > (told.get(receiverId) ?? 0) &&
        (receipts?.get(receiverId)?.get(insightId) ?? 0) <
          (toldLive?.get(insightId) ?? Infinity),
    );
}

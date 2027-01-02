import {
  and,
  compileD1Mutation,
  createD1DatabaseClient,
  eq,
  insertOrIgnore,
  isNull,
  param,
  schema,
  update,
} from "@/lib/db";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import type { Locale } from "@/lib/i18n/config";
import type { NotificationChart } from "@/lib/notifications/chart";
import { insightMessageDraft } from "@/lib/notifications/insight-message";
import { safeJsonStringify } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import type { NotificationMessageDraft } from "@/lib/notifications/message";
import { notificationRuleExpiresAtSeconds } from "@/lib/notifications/schedule";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";

import { listSendingChannels, type SendingChannel } from "./channel-store";
import type { NotificationRuleEvaluationResult } from "./evaluator";
import { readUnheardInsights } from "./insight-rule";
import type { NotificationRecipient, NotificationRule } from "./rule-store";

/** What was already sent at once is looked up for this long. */
const LEAST_KEPT_SECONDS = 3 * 24 * 60 * 60;

type TriggeredEvaluation = Extract<
  NotificationRuleEvaluationResult,
  { status: "triggered" }
>;

export type InsightItems = Parameters<typeof insightMessageDraft>[1];

/** Numbers over several sites cannot be cut down to some of them. */
const seesAll = (
  rule: NotificationRule,
  { siteIds }: Pick<SendingChannel, "siteIds">,
) =>
  siteIds === null || (rule.siteId !== null && siteIds.includes(rule.siteId));

type Insights = NonNullable<TriggeredEvaluation["insights"]>;

const heardUntil = (insights: Insights) =>
  "liveUpTo" in insights
    ? { liveUpTo: insights.liveUpTo }
    : { upTo: insights.upTo };

/** What each channel is told, without what it may not see. */
async function channelDrafts(
  env: Env,
  rule: NotificationRule,
  { message, insights }: TriggeredEvaluation,
  channels: readonly SendingChannel[],
): Promise<
  {
    channel: SendingChannel;
    draft: NotificationMessageDraft | null;
    /** The sites the draft is about. */
    siteIds: string[];
  }[]
> {
  if (!insights) {
    return channels.map((channel) => ({
      channel,
      draft: seesAll(rule, channel) ? message : null,
      siteIds: rule.siteId ? [rule.siteId] : [],
    }));
  }
  const unheard = await readUnheardInsights(env, rule, insights, "channel");
  const heard = heardUntil(insights);
  return channels.map((channel) => {
    const items = unheard(channel.id).filter(
      ({ siteId }) =>
        channel.siteIds === null || channel.siteIds.includes(siteId),
    );
    return {
      channel,
      draft: insightMessageDraft(rule, items, heard),
      siteIds: [...new Set(items.map(({ siteId }) => siteId))],
    };
  });
}

/** One message for one channel, as it waits to be sent. */
interface QueuedMessage {
  channel: SendingChannel;
  draft: NotificationMessageDraft;
  /** The sites the draft is about. */
  siteIds: string[];
  locale: Locale;
  timeZone: string;
}

interface QueueRun {
  rule: NotificationRule;
  eventKey: string;
  evaluation: TriggeredEvaluation;
  chart?: NotificationChart;
  overviewFor: (locale: Locale) => Promise<{ overview?: string[] }>;
  retention: ScheduledTaskRetentionConfig;
}

async function queue(
  env: Env,
  { rule, eventKey, evaluation, chart, overviewFor, retention }: QueueRun,
  messages: readonly QueuedMessage[],
  options?: { readonly updatePending?: boolean },
): Promise<number> {
  const { insights } = evaluation;
  // A run done again may have more to tell than the one that broke off.
  const key =
    insights && "upTo" in insights ? `${eventKey}:${insights.upTo}` : eventKey;
  const now = Math.floor(appNow() / 1000);
  const client = createD1DatabaseClient(env.DB);
  for (const {
    channel,
    draft: shared,
    siteIds,
    locale,
    timeZone,
  } of messages) {
    const draft = {
      ...shared,
      data: { ...shared.data, ...(await overviewFor(locale)) },
    };
    const expiresAt = Math.max(
      notificationRuleExpiresAtSeconds({
        type: draft.type,
        severity: draft.severity,
        createdAtSeconds: now,
        retention,
      }),
      now + LEAST_KEPT_SECONDS,
    );
    const contentJson = safeJsonStringify({
      severity: draft.severity,
      locale,
      timeZone,
      siteIds,
    });
    const dataJson = safeJsonStringify({
      ...draft.data,
      ...(chart ? { chart } : {}),
    });
    const { meta } = await client.run(
      compileD1Mutation(
        insertOrIgnore(schema.notification_deliveries, {
          id: crypto.randomUUID(),
          event_key: key,
          team_id: rule.teamId,
          rule_id: rule.id,
          channel_id: channel.id,
          target_version: channel.targetVersion,
          next_attempt_at: now,
          type: draft.type,
          content_json: contentJson,
          data_json: dataJson,
          created_at: now,
          updated_at: now,
          expires_at: expiresAt,
        }),
        { tag: "notifications.deliveries.insert" },
      ),
    );
    if (options?.updatePending && (meta.changes ?? 0) === 0) {
      // Safely re-scope an unattempted pending personal delivery on resume
      // without touching accepted, in-flight, failed, canceled, or ambiguous sends.
      await client.run(
        compileD1Mutation(
          update(schema.notification_deliveries, (columns) => ({
            set: {
              type: draft.type,
              content_json: contentJson,
              data_json: dataJson,
              updated_at: now,
              expires_at: expiresAt,
            },
            where: and(
              eq(columns.event_key, param(key)),
              eq(columns.channel_id, param(channel.id)),
              eq(columns.target_version, param(channel.targetVersion)),
              eq(columns.status, param("pending")),
              eq(columns.attempts, param(0)),
              isNull(columns.lease_token),
            ),
          })),
          { tag: "notifications.deliveries.update_pending" },
        ),
      );
    }
  }
  return messages.length;
}

/**
 * Keeps what the channels of a rule are to be told. Returns how many channels
 * have it, whether it was written now or by an earlier run of the same event.
 */
export async function queueChannelDeliveries(
  env: Env,
  run: QueueRun,
): Promise<number> {
  const { rule, evaluation } = run;
  const channels = await listSendingChannels(
    env,
    rule.teamId,
    rule.recipient.channels ?? [],
  );
  if (channels.length === 0) return 0;
  const drafts = await channelDrafts(env, rule, evaluation, channels);
  return queue(
    env,
    run,
    drafts.flatMap(({ channel, draft, siteIds }) =>
      draft
        ? {
            channel,
            draft,
            siteIds,
            locale: resolveNotificationLocale(channel.locale),
            timeZone: channel.timeZone,
          }
        : [],
    ),
  );
}

/** What a person is told by a way that only takes some sites. */
export function draftWithin(
  rule: NotificationRule,
  { insights }: TriggeredEvaluation,
  siteIds: string[] | null,
  draft: NotificationMessageDraft,
  /** The insights the draft was made of. */
  items?: InsightItems,
): { draft: NotificationMessageDraft; siteIds: string[] } | null {
  if (insights && items) {
    const seen = items.filter(
      ({ siteId }) => siteIds === null || siteIds.includes(siteId),
    );
    const own = insightMessageDraft(rule, seen, heardUntil(insights));
    return own
      ? { draft: own, siteIds: [...new Set(seen.map(({ siteId }) => siteId))] }
      : null;
  }
  return seesAll(rule, { siteIds })
    ? { draft, siteIds: rule.siteId ? [rule.siteId] : [] }
    : null;
}

/**
 * Keeps what the own channels of a member are to be told: what the message in
 * their inbox says, within what each channel takes.
 */
export async function queuePersonalDeliveries(
  env: Env,
  run: QueueRun & {
    channels: readonly SendingChannel[];
    user: NotificationRecipient;
    draft: NotificationMessageDraft;
    /** The insights the draft was made of. */
    items?: InsightItems;
  },
): Promise<number> {
  const { rule, user, draft, items, channels } = run;
  return queue(
    env,
    run,
    channels.flatMap((channel) => {
      const own = draftWithin(
        rule,
        run.evaluation,
        channel.siteIds,
        draft,
        items,
      );
      return own
        ? {
            channel,
            ...own,
            locale: resolveNotificationLocale(
              channel.locale || user.preferredLocale,
            ),
            timeZone: channel.timeZone || user.timeZone || "",
          }
        : [];
    }),
    { updatePending: true },
  );
}

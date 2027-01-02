import {
  compileD1Mutation,
  createD1DatabaseClient,
  insertOrIgnore,
  schema,
} from "@/lib/db";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import type { Locale } from "@/lib/i18n/config";
import type { NotificationChart } from "@/lib/notifications/chart";
import {
  type NotificationFilters,
  passesFilters,
  takesType,
} from "@/lib/notifications/filters";
import {
  insightMessageDraft,
  severityOf,
} from "@/lib/notifications/insight-message";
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

/** Each insight on its own: one left out must not speak for the rest. */
export const takesInsight = (
  filters: NotificationFilters,
  item: InsightItems[number],
) => passesFilters(filters, "insight", severityOf([item]));

/** A run done again may have more to tell than the one that broke off. */
export const deliveryKey = (
  eventKey: string,
  { insights }: TriggeredEvaluation,
) =>
  insights && "upTo" in insights ? `${eventKey}:${insights.upTo}` : eventKey;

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
    /** Whether its filters left out everything there was for it. */
    excluded: boolean;
  }[]
> {
  if (!insights) {
    return channels.map((channel) => {
      const taken = passesFilters(channel, message.type, message.severity);
      const seen = seesAll(rule, channel);
      return {
        channel,
        draft: seen && taken ? message : null,
        siteIds: rule.siteId ? [rule.siteId] : [],
        excluded: seen && !taken,
      };
    });
  }
  const unheard = await readUnheardInsights(env, rule, insights, "channel");
  const heard = heardUntil(insights);
  return channels.map((channel) => {
    const seen = unheard(channel.id).filter(
      ({ siteId }) =>
        channel.siteIds === null || channel.siteIds.includes(siteId),
    );
    const items = seen.filter((item) => takesInsight(channel, item));
    return {
      channel,
      draft: insightMessageDraft(rule, items, heard),
      siteIds: [...new Set(items.map(({ siteId }) => siteId))],
      excluded: seen.length > 0 && items.length === 0,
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
): Promise<number> {
  const key = deliveryKey(eventKey, evaluation);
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
    const expiresAt = notificationRuleExpiresAtSeconds({
      type: draft.type,
      severity: draft.severity,
      createdAtSeconds: now,
      retention,
    });
    await client.run(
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
          content_json: safeJsonStringify({
            severity: draft.severity,
            locale,
            timeZone,
            siteIds,
          }),
          data_json: safeJsonStringify({
            ...draft.data,
            ...(chart ? { chart } : {}),
          }),
          created_at: now,
          updated_at: now,
          expires_at: Math.max(expiresAt, now + LEAST_KEPT_SECONDS),
        }),
        { tag: "notifications.deliveries.insert" },
      ),
    );
  }
  return messages.length;
}

/**
 * Keeps what the channels of a rule are to be told. Returns how many channels
 * have it, whether it was written now or by an earlier run of the same event.
 * `onExcluded` hears how many were left out by their own filters, which is
 * settled and not to be told later.
 */
export async function queueChannelDeliveries(
  env: Env,
  run: QueueRun,
  onExcluded?: (channels: number) => void,
): Promise<number> {
  const { rule, evaluation } = run;
  // Sorted by type before anything is read or written out for them.
  const listed = await listSendingChannels(
    env,
    rule.teamId,
    rule.recipient.channels ?? [],
  );
  const channels = listed.filter((channel) => takesType(channel, rule.type));
  const drafts = channels.length
    ? await channelDrafts(env, rule, evaluation, channels)
    : [];
  onExcluded?.(
    listed.length -
      channels.length +
      drafts.filter(({ excluded }) => excluded).length,
  );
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
  filters?: NotificationFilters,
): { draft: NotificationMessageDraft; siteIds: string[] } | null {
  if (insights && items) {
    const seen = items.filter(
      (item) =>
        (siteIds === null || siteIds.includes(item.siteId)) &&
        (!filters || takesInsight(filters, item)),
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
      if (!takesType(channel, rule.type)) return [];
      const own = draftWithin(
        rule,
        run.evaluation,
        channel.siteIds,
        draft,
        items,
        channel,
      );
      return own && passesFilters(channel, own.draft.type, own.draft.severity)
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
  );
}

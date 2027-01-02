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
import { insightMessageDraft } from "@/lib/notifications/insight-message";
import { safeJsonStringify } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import { buildLocalizedNotificationMessageFields } from "@/lib/notifications/localized-message";
import type { NotificationMessageDraft } from "@/lib/notifications/message";
import { notificationRuleExpiresAtSeconds } from "@/lib/notifications/schedule";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";

import { listSendingChannels, type SendingChannel } from "./channel-store";
import type { NotificationRuleEvaluationResult } from "./evaluator";
import { readUnheardInsights } from "./insight-rule";
import type { NotificationRule } from "./rule-store";

/** What was already sent at once is looked up for this long. */
const LEAST_KEPT_SECONDS = 3 * 24 * 60 * 60;

type TriggeredEvaluation = Extract<
  NotificationRuleEvaluationResult,
  { status: "triggered" }
>;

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
      // Numbers over several sites cannot be cut down to some of them.
      draft:
        channel.siteIds === null ||
        (rule.siteId !== null && channel.siteIds.includes(rule.siteId))
          ? message
          : null,
      siteIds: rule.siteId ? [rule.siteId] : [],
    }));
  }
  const unheard = await readUnheardInsights(env, rule, insights, "channel");
  const heard =
    "liveUpTo" in insights
      ? { liveUpTo: insights.liveUpTo }
      : { upTo: insights.upTo };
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

/**
 * Keeps what the channels of a rule are to be told. Returns how many channels
 * have it, whether it was written now or by an earlier run of the same event.
 */
export async function queueChannelDeliveries(
  env: Env,
  input: {
    rule: NotificationRule;
    eventKey: string;
    evaluation: TriggeredEvaluation;
    chart?: NotificationChart;
    overviewFor: (locale: Locale) => Promise<{ overview?: string[] }>;
    retention: ScheduledTaskRetentionConfig;
  },
): Promise<number> {
  const { rule, eventKey, evaluation, chart, retention } = input;
  const channels = await listSendingChannels(
    env,
    rule.teamId,
    rule.recipient.channels ?? [],
  );
  if (channels.length === 0) return 0;
  const drafts = await channelDrafts(env, rule, evaluation, channels);
  const { insights } = evaluation;
  // A run done again may have more to tell than the one that broke off.
  const key =
    insights && "upTo" in insights ? `${eventKey}:${insights.upTo}` : eventKey;
  const now = Math.floor(appNow() / 1000);
  const client = createD1DatabaseClient(env.DB);
  let queued = 0;
  for (const { channel, draft: shared, siteIds } of drafts) {
    if (!shared) continue;
    const locale = resolveNotificationLocale(channel.locale);
    const draft = {
      ...shared,
      data: { ...shared.data, ...(await input.overviewFor(locale)) },
    };
    const { title, summary, bodyText } =
      buildLocalizedNotificationMessageFields({
        draft,
        locale,
        timeZone: channel.timeZone || undefined,
      });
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
            title,
            summary,
            bodyText,
            locale,
            timeZone: channel.timeZone,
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
    queued += 1;
  }
  return queued;
}

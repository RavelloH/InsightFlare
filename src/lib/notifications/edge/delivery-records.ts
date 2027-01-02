import {
  and,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  inList,
  join,
  limit,
  param,
  project,
  scan,
  schema,
  sort,
} from "@/lib/db";
import { type Actor, teamsFor } from "@/lib/edge/admin/auth";
import type { Env } from "@/lib/edge/types";
import { safeParseRecord } from "@/lib/notifications/json";

import {
  listNotificationChannels,
  type NotificationChannelOwner,
} from "./channel-store";

const RECORDS = 50;

/** What became of one message; never what it said or where it went. */
export interface NotificationDeliveryRecord {
  id: string;
  channelId: string;
  channelName: string;
  ruleName: string | null;
  status: string;
  /** Why it was not sent. */
  reason: string | null;
  httpStatus: number | null;
  attempts: number;
  createdAt: number;
}

/** The latest messages of the channels of a team, or of one's own. */
export async function listChannelDeliveries(
  env: Env,
  actor: Actor,
  owner: NotificationChannelOwner,
): Promise<NotificationDeliveryRecord[]> {
  // Also refuses whoever may not manage the channels.
  const channels = await listNotificationChannels(env, actor, owner);
  if (channels.length === 0) return [];
  // A person who left a team no longer reads what it sent them.
  const teamIds =
    "teamId" in owner
      ? [owner.teamId]
      : (await teamsFor(env, owner.userId)).map(({ id }) => String(id));
  const database = createD1DatabaseClient(env.DB);
  const found: Omit<
    NotificationDeliveryRecord,
    "channelName" | "ruleName" | "reason" | "httpStatus"
  >[] = [];
  const results = new Map<string, { ruleId: string; resultJson: string }>();

  for (let offset = 0; offset < teamIds.length; offset += 90) {
    const deliveries = scan(schema.notification_deliveries);
    const owned = scan(schema.notification_channels);
    const joined = join(
      deliveries,
      owned,
      eq(deliveries.columns.channel_id, owned.columns.id),
    );
    const matching = filter(
      joined,
      and(
        inList(joined.columns.left_team_id, teamIds.slice(offset, offset + 90)),
        "teamId" in owner
          ? eq(joined.columns.right_team_id, param(owner.teamId))
          : eq(joined.columns.right_user_id, param(owner.userId)),
      ),
    );
    const latest = limit(
      sort(matching, [
        { expression: matching.columns.left_created_at, direction: "DESC" },
      ]),
      RECORDS,
    );
    const page = await database.all(
      compileD1Query(
        project(latest, {
          id: latest.columns.left_id,
          channelId: latest.columns.left_channel_id,
          ruleId: latest.columns.left_rule_id,
          status: latest.columns.left_status,
          resultJson: latest.columns.left_result_json,
          attempts: latest.columns.left_attempts,
          createdAt: latest.columns.left_created_at,
        }),
        { tag: "notifications.deliveries.records" },
      ),
    );
    for (const row of page.results) {
      const id = String(row.id);
      found.push({
        id,
        channelId: String(row.channelId),
        status: String(row.status),
        attempts: Number(row.attempts),
        createdAt: Number(row.createdAt),
      });
      results.set(id, {
        ruleId: String(row.ruleId),
        resultJson: String(row.resultJson ?? ""),
      });
    }
  }

  const shown = found
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, RECORDS);
  if (shown.length === 0) return [];
  const rules = scan(schema.notification_rules);
  const matching = filter(
    rules,
    inList(rules.columns.id, [
      ...new Set(shown.map(({ id }) => results.get(id)!.ruleId)),
    ]),
  );
  const names = await database.all(
    compileD1Query(
      project(matching, {
        id: matching.columns.id,
        name: matching.columns.name,
      }),
      { tag: "notifications.deliveries.rules" },
    ),
  );
  const ruleNames = new Map(
    names.results.map((row) => [String(row.id), String(row.name)]),
  );
  const channelNames = new Map(channels.map(({ id, name }) => [id, name]));

  return shown.map((record) => {
    const { ruleId, resultJson } = results.get(record.id)!;
    const result = safeParseRecord(resultJson);
    return {
      ...record,
      channelName: channelNames.get(record.channelId) ?? "",
      ruleName: ruleNames.get(ruleId) ?? null,
      reason: typeof result.reason === "string" ? result.reason : null,
      httpStatus: typeof result.status === "number" ? result.status : null,
    };
  });
}

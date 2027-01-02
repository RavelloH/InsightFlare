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
import { teamsFor } from "@/lib/edge/admin/auth";
import type { Env } from "@/lib/edge/types";

import type {
  NotificationChannel,
  NotificationChannelOwner,
  NotificationLastDelivery,
} from "./channel-store";

/** How far back the latest delivery of each channel is looked for. */
const WINDOW = 500;
const TRIED = new Set(["accepted", "failed", "unknown"]);

/**
 * Adds when and how each channel was last sent to; never what was said. The
 * caller has already made sure these channels may be read.
 */
export async function withLastDeliveries(
  env: Env,
  owner: NotificationChannelOwner,
  channels: NotificationChannel[],
): Promise<NotificationChannel[]> {
  if (channels.length === 0) return channels;
  // A person who left a team no longer reads what it sent them.
  const teamIds =
    "teamId" in owner
      ? [owner.teamId]
      : (await teamsFor(env, owner.userId)).map(({ id }) => String(id));
  const database = createD1DatabaseClient(env.DB);
  const latest = new Map<string, NotificationLastDelivery>();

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
    const newest = limit(
      sort(matching, [
        { expression: matching.columns.left_created_at, direction: "DESC" },
      ]),
      WINDOW,
    );
    const { results } = await database.all(
      compileD1Query(
        project(newest, {
          channelId: newest.columns.left_channel_id,
          status: newest.columns.left_status,
          attempts: newest.columns.left_attempts,
          updatedAt: newest.columns.left_updated_at,
        }),
        { tag: "notifications.deliveries.latest" },
      ),
    );
    // Filtered here: asked of the database, the status would pick an index
    // that walks the deliveries of every team.
    for (const row of results) {
      // Waiting to be tried again still means that the last try did not work.
      const status =
        row.status === "pending" && Number(row.attempts) > 0
          ? "failed"
          : String(row.status);
      if (!TRIED.has(status)) continue;
      const channelId = String(row.channelId);
      const at = Number(row.updatedAt);
      if (at <= (latest.get(channelId)?.at ?? -1)) continue;
      latest.set(channelId, {
        status: status as NotificationLastDelivery["status"],
        at,
      });
    }
  }

  return channels.map((channel) => ({
    ...channel,
    lastDelivery: latest.get(channel.id) ?? null,
  }));
}

import { type Actor, requireActor } from "@/lib/edge/admin/auth";
import {
  bad,
  forb,
  jsonResponseFor,
  na,
  nf,
  parseJson,
} from "@/lib/edge/admin/response";
import type { Env } from "@/lib/edge/types";
import {
  createNotificationChannel,
  deleteNotificationChannel,
  listNotificationChannels,
  type NotificationChannelOwner,
  notificationChannelsEnabled,
  testNotificationChannel,
  updateNotificationChannel,
} from "@/lib/notifications/edge/channel-store";
import { listChannelDeliveries } from "@/lib/notifications/edge/delivery-records";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function failure(error: unknown, req: Request): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "Forbidden") return forb("Forbidden", undefined, req);
  if (message === "Not Found") return nf("Not Found", undefined, req);
  return bad(message, undefined, req);
}

/** Personal channels are asked for by name, never by leaving the team out. */
function channelOwner(
  actor: Actor,
  owner: unknown,
  teamId: unknown,
): NotificationChannelOwner {
  if (owner === "personal") return { userId: actor.user.id };
  const id = text(teamId);
  if (!id) throw new Error("teamId is required");
  return { teamId: id };
}

export async function handleNotificationChannelTestAdmin(
  req: Request,
  env: Env,
): Promise<Response> {
  const actor = await requireActor(env, req);
  if (actor instanceof Response) return actor;
  if (req.method !== "POST") return na(req);
  try {
    const channelId = text((await parseJson(req)).channelId);
    if (!channelId) return bad("channelId is required", undefined, req);
    const data = await testNotificationChannel(env, actor, channelId);
    return jsonResponseFor(req, { ok: true, data });
  } catch (error) {
    return failure(error, req);
  }
}

export async function handleNotificationDeliveriesAdmin(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const actor = await requireActor(env, req);
  if (actor instanceof Response) return actor;
  if (req.method !== "GET") return na(req);
  try {
    const owner = channelOwner(
      actor,
      url.searchParams.get("owner"),
      url.searchParams.get("teamId"),
    );
    const data = await listChannelDeliveries(env, actor, owner);
    return jsonResponseFor(req, { ok: true, data });
  } catch (error) {
    return failure(error, req);
  }
}

export async function handleNotificationChannelsAdmin(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const actor = await requireActor(env, req);
  if (actor instanceof Response) return actor;

  try {
    if (req.method === "GET") {
      const owner = channelOwner(
        actor,
        url.searchParams.get("owner"),
        url.searchParams.get("teamId"),
      );
      const data = {
        enabled: notificationChannelsEnabled(env),
        channels: await listNotificationChannels(env, actor, owner),
      };
      return jsonResponseFor(req, { ok: true, data });
    }
    if (req.method === "POST") {
      const body = await parseJson(req);
      const owner = channelOwner(actor, body.owner, body.teamId);
      const data = await createNotificationChannel(env, actor, owner, body);
      return jsonResponseFor(req, { ok: true, data });
    }
    if (req.method === "PATCH") {
      const body = await parseJson(req);
      const channelId = text(body.channelId);
      if (!channelId) return bad("channelId is required", undefined, req);
      const data = await updateNotificationChannel(env, actor, channelId, body);
      return jsonResponseFor(req, { ok: true, data });
    }
    if (req.method === "DELETE") {
      const id = url.searchParams.get("id")?.trim() || "";
      if (!id) return bad("id is required", undefined, req);
      await deleteNotificationChannel(env, actor, id);
      return jsonResponseFor(req, { ok: true, data: { id, removed: true } });
    }
  } catch (error) {
    return failure(error, req);
  }
  return na(req);
}

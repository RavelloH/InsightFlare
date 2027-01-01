import { type Context, Hono } from "hono";

import {
  type AskRefusal,
  ConversationActionSchema,
  ConversationCreateSchema,
  type ConversationList,
  type ConversationPage,
} from "@/lib/ai/conversations";
import { isValidTimeZone } from "@/lib/analytics/time-zone";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  hasAgentBindings,
  isAgentUsable,
} from "@/lib/edge/ai/agent/connection";
import {
  AGENT_SOCKET_LEASE_HEADER,
  AGENT_SOCKET_LEASE_MS,
} from "@/lib/edge/ai/agent/socket";
import { conversationsOf } from "@/lib/edge/ai/agent/stub";
import { requireSession } from "@/lib/edge/auth/session-auth";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import { checkOriginOrReferer } from "@/lib/hono/middleware/public-api-gate";
import type { AppEnv } from "@/lib/hono/types";
import { readJsonBody } from "@/lib/hono/utils/json-body";

/**
 * The conversations of the signed-in user. The user always comes from the
 * session, never from the request, so nobody can name another one: neither can
 * an administrator, who only sees how much was used.
 */
export const privateConversationRoutes = new Hono<AppEnv>();

const invalid = (request: Request) =>
  jsonError(
    "validation_failed",
    "Request validation failed",
    400,
    undefined,
    request,
  );
const notFound = (request: Request) =>
  jsonError(
    "not_found",
    "There is no such conversation",
    404,
    undefined,
    request,
  );

/** The user and their object, or the response that ends the request. */
async function open(c: Context<AppEnv>) {
  const request = c.req.raw;
  const actor = await requireActor(c.env, request);
  if (actor instanceof Response) return actor;
  if (!hasAgentBindings(c.env)) return null;
  return {
    request,
    userId: actor.user.id,
    agent: conversationsOf(c.env, actor.user.id),
  };
}

const validPage = (page: ConversationPage) =>
  page.from < page.to && isValidTimeZone(page.timeZone);

/** GET lists them, POST asks the first question of a new one, DELETE is for all. */
privateConversationRoutes.all("/", async (c) => {
  const opened = await open(c);
  if (opened instanceof Response) return opened;
  const request = c.req.raw;
  if (request.method === "GET")
    return jsonSuccess(
      {
        available: await isAgentUsable(c.env),
        conversations: opened ? await opened.agent.list() : [],
      } satisfies ConversationList,
      { request },
    );
  if (request.method === "DELETE") {
    await opened?.agent.wipe();
    return jsonSuccess({ deleted: true }, { request });
  }
  if (request.method !== "POST")
    return methodNotAllowed(request, "GET, POST, DELETE");
  const parsed = ConversationCreateSchema.safeParse(
    await readJsonBody(request),
  );
  if (!parsed.success || !validPage(parsed.data.page)) return invalid(request);
  if (!opened)
    return jsonSuccess(
      { ok: false, reason: "unavailable" satisfies AskRefusal },
      { request },
    );
  return jsonSuccess(
    await opened.agent.ask({
      ...parsed.data,
      userId: opened.userId,
      conversationId: null,
    }),
    { request },
  );
});

/** Carries what happens in all conversations of the user, and nothing back. */
privateConversationRoutes.get("/socket", async (c) => {
  const opened = await open(c);
  if (opened instanceof Response) return opened;
  // Browsers let other sites open sockets, with the cookies of the user.
  if (!checkOriginOrReferer(opened?.request ?? c.req.raw))
    return new Response("Forbidden", { status: 403 });
  if (!opened) return new Response("Service unavailable", { status: 503 });
  const session = await requireSession(opened.request, c.env);
  const remaining = Number(session?.exp) * 1000 - appNow();
  if (!(remaining > 0)) return new Response("Unauthorized", { status: 401 });
  const forwarded = new Request(
    "https://agent.internal/socket",
    opened.request,
  );
  forwarded.headers.set(
    AGENT_SOCKET_LEASE_HEADER,
    String(Date.now() + Math.min(remaining, AGENT_SOCKET_LEASE_MS)),
  );
  return opened.agent.fetch(forwarded);
});

/** What one step of an answer read, which is too long to send with all. */
privateConversationRoutes.get("/:id/turns/:turnId/steps/:stepId", async (c) => {
  const opened = await open(c);
  if (opened instanceof Response) return opened;
  const text = await opened?.agent.output(
    c.req.param("id"),
    Number(c.req.param("turnId")) || 0,
    c.req.param("stepId"),
  );
  return typeof text === "string"
    ? jsonSuccess({ text }, { request: c.req.raw })
    : notFound(c.req.raw);
});

privateConversationRoutes.all("/:id", async (c) => {
  const opened = await open(c);
  if (opened instanceof Response) return opened;
  const request = c.req.raw;
  if (!opened) return notFound(request);
  const { agent, userId } = opened;
  const id = c.req.param("id");
  if (request.method === "GET") {
    const detail = await agent.detail(id);
    return detail ? jsonSuccess(detail, { request }) : notFound(request);
  }
  if (request.method === "DELETE") {
    await agent.remove(id);
    return jsonSuccess({ deleted: true }, { request });
  }
  if (request.method !== "POST")
    return methodNotAllowed(request, "GET, POST, DELETE");
  const parsed = ConversationActionSchema.safeParse(
    await readJsonBody(request),
  );
  if (!parsed.success) return invalid(request);
  const { data } = parsed;
  switch (data.action) {
    case "ask": {
      if (!validPage(data.page)) return invalid(request);
      const { question, page, replaces } = data;
      return jsonSuccess(
        await agent.ask({
          userId,
          conversationId: id,
          question,
          page,
          replaces,
        }),
        { request },
      );
    }
    case "continue":
      return jsonSuccess(await agent.continue(id, data.turnId), { request });
    case "stop":
      return jsonSuccess(await agent.stop(id, data.turnId), { request });
    case "rename":
      return jsonSuccess(await agent.rename(id, data.title), { request });
    case "created":
      return jsonSuccess(
        await agent.markCreated(id, data.turnId, data.proposalId, data.created),
        { request },
      );
    case "read":
      return jsonSuccess(await agent.markRead(id), { request });
  }
});

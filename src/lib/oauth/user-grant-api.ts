import { z } from "zod";

import {
  extractSessionToken,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { digest, opaque } from "./core";
import { body, error, unique } from "./http";
import { parseProtocolJson } from "./json";
import {
  editHintCookie,
  grantEdit,
  grantSelection,
  type UserGrantService,
} from "./user-grants";

const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const decision = z.discriminatedUnion("decision", [
  z.strictObject({ handle, decision: z.literal("deny") }),
  z.strictObject({
    handle,
    decision: z.literal("approve"),
    selection: grantSelection,
  }),
]);
const options = z.object({
  kind: z.enum(["sites", "teams"]).optional(),
  after: z.string().max(120).default(""),
  q: z.string().max(96).default(""),
});

/** React data boundary. Only the protocol entry creates a consent handle. */
export async function userGrantApi(
  request: Request,
  env: Env,
  service: UserGrantService,
  kind: "consent" | "edit",
) {
  const run = async () => {
    if (
      new URL(request.url).origin !== service.issuer ||
      request.headers.has("authorization")
    )
      return error("access_denied", 403);
    const session = await requireSession(request, env);
    if (!session) return error("access_denied", 401);
    const user = session.userId,
      sessionHash = digest(extractSessionToken(request));
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (!unique(params)) return error();
      const paging = options.safeParse({
        kind: params.get("kind") ?? undefined,
        after: params.get("after") ?? "",
        q: params.get("q") ?? "",
      });
      if (!paging.success) return error();
      const detail =
        kind === "consent"
          ? await service.consentDetails(
              user,
              sessionHash,
              params.get("handle") ?? "",
            )
          : await service.grantDetails(user, params.get("id") ?? "");
      if (!detail) return error("not_found", 404);
      if (paging.data.kind) {
        return Response.json(
          await service.choices(
            user,
            paging.data.kind,
            paging.data.after,
            paging.data.q,
          ),
        );
      }
      return Response.json({
        ...detail,
        account: session.displayName || session.username,
        systemAdmin: session.systemRole === "admin",
      });
    }
    if (
      request.method !== "POST" ||
      request.headers.get("origin") !== service.issuer
    )
      return error("access_denied", 403);
    let parsed: unknown;
    try {
      const raw = await body(request, true);
      if (raw === null) return error();
      parsed = parseProtocolJson(raw);
    } catch {
      return error();
    }
    if (kind === "consent") {
      const data = decision.safeParse(parsed);
      if (!data.success) return error();
      const result = await service.consent(
        user,
        sessionHash,
        data.data.handle,
        data.data.decision === "approve" ? data.data.selection : null,
      );
      return result
        ? Response.json({ redirect: result.redirect })
        : error("access_denied", 403);
    }
    const data = grantEdit.safeParse(parsed);
    if (!data.success) return error();
    const nonce = opaque();
    const result = await service.edit(user, data.data, { sessionHash, nonce });
    return Response.json(result, {
      headers:
        result.status === "ok" &&
        result.reconnect &&
        /^[A-Za-z0-9_-]{1,120}$/.test(data.data.id)
          ? {
              "Set-Cookie": `${editHintCookie}=${data.data.id}.${nonce}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
            }
          : undefined,
      status:
        result.status === "ok"
          ? 200
          : result.status === "not_found"
            ? 404
            : result.status === "invalid"
              ? 400
              : 409,
    });
  };
  const response = await run();
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, { status: response.status, headers });
}

import { Hono } from "hono";

import { createDatabaseRuntime } from "@/lib/db";
import { extractApiKeyToken } from "@/lib/edge/auth/api-key-auth";
import { parseApiKey } from "@/lib/edge/auth/api-key-store";
import { safeErrorLogData } from "@/lib/edge/observability/logger";
import type { AppEnv } from "@/lib/hono/types";
import { instanceSettings, readInstance } from "@/lib/oauth/instance";
import { UserGrantService } from "@/lib/oauth/user-grants";
import { UserOAuthStore } from "@/lib/oauth/user-store";

export const integrations = new Hono<AppEnv>();
for (const path of [
  "/oauth/instance",
  "/mcp",
  "/authorize",
  "/oauth/register",
  "/oauth/grants",
  "/oauth/grant",
  "/oauth/consent",
  "/oauth/token",
  "/oauth/revoke",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp",
]) {
  integrations.all(path, async (c) => {
    const request = c.req.raw;
    const here = new URL(request.url).origin;
    const origin = request.headers.get("origin");
    if (request.method === "POST" && origin !== null && origin !== here)
      return new Response(null, { status: 403 });
    try {
      if (path === "/authorize" && import.meta.env.VITE_DEMO_MODE === "1") {
        if (request.method !== "GET")
          return new Response(null, {
            status: 405,
            headers: { Allow: "GET", "Cache-Control": "no-store" },
          });
        const locale = new URL(request.url).searchParams.get("locale") ?? "en";
        return new Response(null, {
          status: 303,
          headers: {
            Location:
              "/" +
              (["en", "zh", "zh-tw", "ja"].includes(locale) ? locale : "en") +
              "/authorize",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      // The old preview flag must never enable a simulated consent in production.
      if (
        path === "/authorize" &&
        new URL(request.url).searchParams.has("preview")
      )
        return new Response(null, {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      const key = path === "/mcp" && !!parseApiKey(extractApiKeyToken(request));
      const admin = path === "/oauth/instance";
      const instance = admin || key ? null : await readInstance(c.env);
      const issuer = instance?.publicOrigin ?? "";
      if (!admin && !key && issuer !== here) {
        if (path === "/oauth/grants" && request.method === "GET") {
          const { requireSession } =
            await import("@/lib/edge/auth/session-auth");
          if (!(await requireSession(request, c.env)))
            return new Response(null, { status: 401 });
          return Response.json(
            {
              url: (issuer || here) + "/mcp",
              oauth: false,
              grants: [],
              next: null,
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        }
        return new Response(null, {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }
      const store = new UserOAuthStore(
        createDatabaseRuntime(c.env.DB),
        instance?.epoch ?? "",
      );
      let response: Response;
      if (admin) {
        response = await instanceSettings(request, c.env, store);
        if (response.ok && request.method === "POST")
          c.get("observabilityLogger")?.info("instance.settings.updated");
      } else if (path === "/oauth/grants") {
        const { manageUserGrants } = await import("@/lib/oauth/user-manage");
        response = await manageUserGrants(request, c.env, store, issuer);
      } else if (path === "/oauth/consent" || path === "/oauth/grant") {
        const { userGrantApi } = await import("@/lib/oauth/user-grant-api");
        response = await userGrantApi(
          request,
          c.env,
          new UserGrantService(store.db, issuer, store.epoch),
          path === "/oauth/consent" ? "consent" : "edit",
        );
      } else if (path === "/mcp") {
        const { createMcpFailureLogger, mcp } =
          await import("@/lib/mcp/server");
        response = await mcp(
          request,
          c.env,
          store,
          issuer,
          createMcpFailureLogger(c.get("observabilityLogger")),
        );
      } else if (path === "/authorize") {
        const { beginUserConsent } = await import("@/lib/oauth/user-consent");
        response = await beginUserConsent(request, c.env, store, issuer);
      } else {
        const { oauthEndpoint } = await import("@/lib/oauth/http");
        response = await oauthEndpoint(request, store, issuer);
      }
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      c.get("observabilityLogger")?.error("integrations.unhandled_error", {
        ...safeErrorLogData(error),
        route: path,
      });
      return Response.json(
        { error: "temporarily_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  });
}

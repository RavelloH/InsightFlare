import { Hono } from "hono";

import { createDatabaseRuntime } from "@/lib/db";
import type { AppEnv } from "@/lib/hono/types";
import { pinnedClients } from "@/lib/oauth/http";
import { OAuthStore } from "@/lib/oauth/store";

export const integrations = new Hono<AppEnv>();
for (const path of [
  "/mcp",
  "/authorize",
  "/oauth/register",
  "/oauth/grants",
  "/oauth/token",
  "/oauth/revoke",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/api/v1",
]) {
  integrations.all(path, async (c) => {
    const request = c.req.raw;
    const issuer = c.env.OAUTH_ISSUER;
    if (
      !issuer ||
      !issuer.startsWith("https://") ||
      new URL(request.url).origin !== issuer
    )
      return new Response(null, { status: 404 });
    const origin = request.headers.get("origin");
    if (request.method === "POST" && origin !== null && origin !== issuer)
      return new Response(null, { status: 403 });
    try {
      const store = new OAuthStore(
        createDatabaseRuntime(c.env.DB),
        pinnedClients(c.env.OAUTH_PUBLIC_CLIENTS).map((c) => c.client_id),
      );
      let response: Response;
      if (path === "/oauth/grants") {
        const { manage } = await import("@/lib/oauth/manage");
        response = await manage(request, c.env, store, issuer);
      } else if (path === "/mcp") {
        const { mcp } = await import("@/lib/mcp/server");
        response = await mcp(request, c.env, store, issuer, () =>
          c.get("observabilityLogger")?.warn("mcp.failed"),
        );
      } else if (path === "/authorize") {
        const { consent } = await import("@/lib/oauth/consent");
        response = await consent(request, c.env, store, issuer);
      } else {
        const { oauthEndpoint } = await import("@/lib/oauth/http");
        response = await oauthEndpoint(
          request,
          store,
          issuer,
          c.env.OAUTH_PUBLIC_CLIENTS,
        );
      }
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      // Chromium sends Origin: null on a form POST from a no-referrer document.
      // Send only the issuer origin on the consent page. The callback stays private.
      headers.set(
        "Referrer-Policy",
        path === "/authorize" &&
          request.method === "GET" &&
          response.status === 200
          ? "strict-origin"
          : "no-referrer",
      );
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return Response.json(
        { error: "temporarily_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  });
}

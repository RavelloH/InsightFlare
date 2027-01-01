import { Hono } from "hono";

import { SESSION_COOKIE, SESSION_DURATION_SECONDS } from "@/lib/constants";
import {
  handleLegacyAuthLogin,
  handleLegacyAuthLogout,
} from "@/lib/edge/auth/legacy-auth";
import {
  BODY_SIZE_LIMITS,
  parseBoundedRequestBody,
  payloadTooLargeResponse,
  safeLoginNext,
} from "@/lib/form-helpers";
import type { AppEnv } from "@/lib/hono/types";
import { bad, jsonResponseFor, nf as notFound } from "@/lib/response";
const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";
export const publicSessionRoutes = new Hono<AppEnv>();
async function demoLogin(request: Request): Promise<Response> {
  const parsed = await parseBoundedRequestBody(
    request,
    BODY_SIZE_LIMITS.LOGIN,
    {
      allowEmpty: true,
      fallbackJsonWithoutContentType: true,
    },
  );
  if (!parsed.ok) {
    if (parsed.reason === "too_large") {
      return payloadTooLargeResponse(BODY_SIZE_LIMITS.LOGIN);
    }
    return bad("Invalid request body", "invalid_body", request);
  }
  const next = safeLoginNext(parsed.body.next);
  const { getDemoTeams, getDemoUser } = await import("@/lib/demo/admin/users");
  const response = jsonResponseFor(request, {
    ok: true,
    data: { next, user: getDemoUser(), teams: getDemoTeams() },
  });
  response.headers.set(
    "set-cookie",
    `${SESSION_COOKIE}=demo-token; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DURATION_SECONDS}`,
  );
  return response;
}
publicSessionRoutes.post("/", (c) =>
  isDemoBuild ? demoLogin(c.req.raw) : handleLegacyAuthLogin(c.req.raw, c.env),
);
publicSessionRoutes.delete("/", (c) => handleLegacyAuthLogout(c.req.raw));
publicSessionRoutes.all("/*", () => notFound());

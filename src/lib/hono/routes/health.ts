import { Hono } from "hono";

import type { AppEnv } from "@/lib/hono/types";
import { rootSecret } from "@/lib/secrets";

const HEALTH_HEADERS = { "content-type": "application/json" };

function healthResponse(env: AppEnv["Bindings"]): Response {
  const d1 = Boolean(env.DB);
  const durableObject = Boolean(env.INGEST_DO);
  const kv = Boolean(env.SITE_SETTINGS_KV);
  const secret = Boolean(rootSecret(env));
  const isDemo =
    env.DEMO_MODE === "1" || import.meta.env.VITE_DEMO_MODE === "1";
  const ok = isDemo || (d1 && durableObject && kv && secret);

  return new Response(
    JSON.stringify({
      ok,
      service: "insightflare",
      now: new Date().toISOString(),
      bindings: {
        d1,
        durableObject,
        kv,
        secret,
        taskRunner: Boolean(env.TASK_RUNNER_DO),
        r2Archive: Boolean(env.ARCHIVE_BUCKET),
      },
    }),
    {
      status: ok ? 200 : 503,
      headers: HEALTH_HEADERS,
    },
  );
}

export const healthRoutes = new Hono<AppEnv>();

healthRoutes.get("/healthz", (c) => healthResponse(c.env));

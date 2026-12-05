import { requireActor } from "@/lib/edge/admin/auth";
import {
  bad,
  forb,
  jsonResponseFor,
  na,
  parseJson,
} from "@/lib/edge/admin/response";
import {
  readAutomaticIssueFeedbackConfig,
  writeAutomaticIssueFeedbackConfig,
} from "@/lib/edge/performance-report/config";
import type { Env } from "@/lib/edge/types";

export async function handleAutomaticIssueFeedbackConfigAdmin(
  req: Request,
  env: Env,
): Promise<Response> {
  const actor = await requireActor(env, req);
  if (actor instanceof Response) return actor;
  if (!actor.isAdmin)
    return forb(
      "Only system admins can manage automatic issue feedback",
      undefined,
      req,
    );
  if (req.method === "GET")
    return jsonResponseFor(req, {
      ok: true,
      data: await readAutomaticIssueFeedbackConfig(env),
    });
  if (req.method !== "PATCH") return na(req);
  const body = await parseJson(req);
  if (Object.keys(body).length !== 1 || typeof body.enabled !== "boolean")
    return bad(
      "Expected a boolean enabled setting",
      "invalid_performance_reporting_config",
      req,
    );
  return jsonResponseFor(req, {
    ok: true,
    data: await writeAutomaticIssueFeedbackConfig(env, body.enabled),
  });
}

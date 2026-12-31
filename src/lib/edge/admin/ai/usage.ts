import {
  AI_UNITS,
  AI_USAGE_MAX_DAYS,
  type AiUsageReport,
} from "@/lib/ai/config";
import { requireActor } from "@/lib/edge/admin/auth";
import { bad, forb, jsonResponseFor, na } from "@/lib/edge/admin/response";
import { aiLedger } from "@/lib/edge/ai/workers-ai";
import { readRetentionConfig } from "@/lib/edge/scheduled-tasks/retention-config";
import type { Env } from "@/lib/edge/types";

/** Counts only. What was asked and answered stays with the user. */
export async function handleAiUsageAdmin(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const actor = await requireActor(env, request);
  if (actor instanceof Response) return actor;
  if (!actor.isAdmin)
    return forb("Only system admin can read AI usage", undefined, request);
  if (request.method !== "GET") return na(request);

  const unit = AI_UNITS.find((value) => value === url.searchParams.get("unit"));
  if (!unit) return bad("unit must be neurons or tokens", undefined, request);
  const wanted = Number(url.searchParams.get("days") ?? AI_USAGE_MAX_DAYS);
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > AI_USAGE_MAX_DAYS)
    return bad(
      `days must be a whole number from 1 to ${AI_USAGE_MAX_DAYS}`,
      undefined,
      request,
    );

  const { AI_LEDGER_DO } = env;
  let data: AiUsageReport | null = null;
  if (AI_LEDGER_DO) {
    const { aiUsageDays } = await readRetentionConfig(env);
    const days = Math.min(wanted, aiUsageDays);
    const ledger = aiLedger({ ...env, AI_LEDGER_DO });
    const [today, history] = await Promise.all([
      ledger.today(unit),
      ledger.history(unit, days),
    ]);
    data = {
      days,
      lastDay: history.today,
      used: today.used,
      reserved: today.reserved,
      providerExhausted: today.providerExhausted,
      points: history.points,
      entries: history.entries,
    };
  }
  return jsonResponseFor(request, { ok: true, data });
}

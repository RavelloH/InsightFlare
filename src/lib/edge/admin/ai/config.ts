import {
  AI_MODELS,
  AI_USAGE_TREND_DAYS,
  type AiConfig,
  parseAiConfigUpdate,
  type PublicAiConfig,
  SYSTEM_AI_CONFIG_KEY,
} from "@/lib/ai/config";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  bad,
  forb,
  jsonResponseFor,
  na,
  parseJson,
} from "@/lib/edge/admin/response";
import type { AiUnit } from "@/lib/edge/ai/ledger";
import {
  aiLedger,
  hasAiBindings,
  readAiConfig,
} from "@/lib/edge/ai/workers-ai";
import { readRetentionConfig } from "@/lib/edge/scheduled-tasks/retention-config";
import { upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

const CATALOGUE_TIMEOUT_MS = 3_000;

/** Model names in Cloudflare's catalogue, or null when it cannot be read. */
async function readCatalogue(ai: Ai): Promise<Set<string> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await Promise.race([
      ai.models({ task: "Text Generation", per_page: 100 }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CATALOGUE_TIMEOUT_MS);
      }),
    ]);
    return models && models.length > 0
      ? new Set(models.map((model) => model.name))
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readAiUsageTrend(
  env: Env & Required<Pick<Env, "AI_LEDGER_DO">>,
  unit: AiUnit,
): Promise<PublicAiConfig["trend"]> {
  try {
    const { aiUsageDays } = await readRetentionConfig(env);
    const days = Math.min(aiUsageDays, AI_USAGE_TREND_DAYS);
    return { days, ...(await aiLedger(env).history(unit, days)) };
  } catch {
    return null;
  }
}

async function publicConfig(
  env: Env,
  config: AiConfig,
): Promise<PublicAiConfig> {
  const bound = hasAiBindings(env);
  const [catalogue, usage, trend] = bound
    ? await Promise.all([
        readCatalogue(env.AI),
        aiLedger(env)
          .today("neurons")
          .catch(() => null),
        readAiUsageTrend(env, "neurons"),
      ])
    : [null, null, null];
  return {
    ...config,
    bindingAvailable: bound,
    models: AI_MODELS.map(({ id, label }) => ({
      id,
      label,
      available: catalogue ? catalogue.has(id) : null,
    })),
    usage,
    trend,
  };
}

export async function handleAiConfigAdmin(
  request: Request,
  env: Env,
): Promise<Response> {
  const actor = await requireActor(env, request);
  if (actor instanceof Response) return actor;
  if (!actor.isAdmin)
    return forb("Only system admin can manage AI settings", undefined, request);

  const current = await readAiConfig(env);
  if (request.method === "GET")
    return jsonResponseFor(request, {
      ok: true,
      data: await publicConfig(env, current),
    });
  if (request.method !== "PATCH") return na(request);

  const update = parseAiConfigUpdate(await parseJson(request));
  if (!update.ok) return bad(update.message, undefined, request);
  const next: AiConfig = {
    ...current,
    ...update.input,
    updatedAt: Date.now(),
  };
  await upsertConfig(env, SYSTEM_AI_CONFIG_KEY, { ...next });
  return jsonResponseFor(request, {
    ok: true,
    data: await publicConfig(env, next),
  });
}

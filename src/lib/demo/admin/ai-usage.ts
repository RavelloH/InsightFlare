import { AI_CHART_FEATURE } from "@/lib/ai/chart-explanation";
import {
  AI_BACKGROUND_USER_ID,
  AI_MODELS,
  AI_REPORT_FEATURE,
  AI_USAGE_MAX_DAYS,
  type AiUnit,
  type AiUsageEntry,
  type AiUsagePoint,
  type AiUsageReport,
} from "@/lib/ai/config";
import { AI_CONVERSATION_FEATURE } from "@/lib/ai/conversations";
import { AI_RULE_FEATURE } from "@/lib/ai/rule-description";
import { getDemoUsers } from "@/lib/demo/admin/users";

const DAY_MS = 86_400_000;

/** The same numbers for the same day, whatever range is shown. */
export function generateDemoAiUsage(
  unit: AiUnit,
  days: number,
  chatModel: string,
  now = Date.now(),
): AiUsageReport {
  const range = Math.min(Math.max(Math.trunc(days) || 1, 1), AI_USAGE_MAX_DAYS);
  const users = getDemoUsers().map(({ id }) => id);
  const sources =
    unit === "tokens"
      ? users.slice(0, 5).map((userId, index) => ({
          userId,
          feature: AI_CONVERSATION_FEATURE,
          model: chatModel,
          most: 14 - index * 2,
          input: 9_200,
          cached: 7_100,
          output: 640,
        }))
      : [
          ...users.slice(0, 3).map((userId, index) => ({
            userId,
            feature: index === 2 ? AI_RULE_FEATURE : AI_CHART_FEATURE,
            model: AI_MODELS[0].id,
            most: 16 - index * 5,
            input: 700,
            cached: 0,
            output: 200,
          })),
          {
            userId: AI_BACKGROUND_USER_ID,
            feature: AI_REPORT_FEATURE,
            model: AI_MODELS[0].id,
            most: 4,
            input: 900,
            cached: 0,
            output: 160,
          },
        ];
  const today = Math.floor(now / DAY_MS);
  const entries: AiUsageEntry[] = sources.map(({ userId, feature, model }) => ({
    userId,
    feature,
    model,
    amount: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    requests: 0,
  }));
  const points = Array.from({ length: range }, (_, index) => {
    const day = today - (range - 1 - index);
    const date = new Date(day * DAY_MS).toISOString().slice(0, 10);
    const features = new Map<string, AiUsagePoint>();
    sources.forEach((source, i) => {
      const requests = (day * 7 + i * 5 + ((day * day) % 11)) % source.most;
      const inputTokens = requests * source.input;
      const outputTokens = requests * source.output;
      const amount =
        unit === "tokens"
          ? inputTokens + outputTokens
          : (inputTokens * AI_MODELS[0].inputRate +
              outputTokens * AI_MODELS[0].outputRate) /
            1_000_000;
      const entry = entries[i]!;
      entry.requests += requests;
      entry.inputTokens += inputTokens;
      entry.cachedTokens += requests * source.cached;
      entry.outputTokens += outputTokens;
      entry.amount += amount;
      const point = features.get(source.feature) ?? {
        day: date,
        feature: source.feature,
        amount: 0,
        requests: 0,
      };
      point.requests += requests;
      point.amount += amount;
      if (requests > 0) features.set(source.feature, point);
    });
    return [...features.values()];
  }).flat();
  const lastDay = new Date(today * DAY_MS).toISOString().slice(0, 10);
  return {
    days: range,
    lastDay,
    used: points
      .filter(({ day }) => day === lastDay)
      .reduce((sum, { amount }) => sum + amount, 0),
    reserved: 0,
    providerExhausted: false,
    points,
    entries: entries
      .filter(({ requests }) => requests > 0)
      .sort((a, b) => b.amount - a.amount),
  };
}

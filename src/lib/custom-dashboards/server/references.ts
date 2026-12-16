import {
  calculatedParamsSchema,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import {
  type DashboardConfig,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  type DashboardAccess,
  type DashboardSubject,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import type { Env } from "@/lib/edge/types";

export type ReferenceTarget = {
  type: "goal" | "funnel";
  siteId: string;
  id: string;
};
export function dashboardReferences(
  config: DashboardConfig,
  target: ReferenceTarget,
) {
  const matches: {
    cardId: string;
    slotId: string;
    bindingId: string;
    operand?: string;
  }[] = [];
  for (const card of config.cards)
    for (const [slotId, slot] of Object.entries(card.slots)) {
      if (!slot.type) continue;
      const definition = dataDefinition(slot.type.definitionId);
      for (const binding of slot.bindings) {
        if (
          definition?.params?.includes(target.type) &&
          binding.source.type === "site" &&
          binding.source.siteId === target.siteId &&
          binding.sourceParams[
            target.type === "goal" ? "goalId" : "funnelId"
          ] === target.id
        )
          matches.push({ cardId: card.id, slotId, bindingId: binding.id });
        if (target.type !== "goal" || slot.type.definitionId !== "calculated")
          continue;
        const parsed = calculatedParamsSchema.safeParse(
          slot.type.semanticParams,
        );
        if (!parsed.success) continue;
        const formula = parseFormula(parsed.data.formula);
        if (!formula.ok) continue;
        for (const key of formula.operands) {
          const operand = parsed.data.operands[key];
          if (
            !operand ||
            operand.goalId !== target.id ||
            !dataDefinition(operand.definitionId)?.params?.includes("goal")
          )
            continue;
          const source =
            operand.source === "inherit" ? binding.source : operand.source;
          if (source.type === "site" && source.siteId === target.siteId)
            matches.push({
              cardId: card.id,
              slotId,
              bindingId: binding.id,
              operand: key,
            });
        }
      }
    }
  return matches;
}
export const REFERENCE_SCAN_LIMITS = {
  dashboardsPerScope: 4,
  bindings: 24,
} as const;
/** Advisory, bounded scan. Reuse normal visibility and source authorization
 * for both list and full config. Never return inaccessible candidates,
 * candidate counts, or a claim of global completeness. */
export async function scanVisibleDashboardReferences(
  env: Env,
  access: DashboardAccess,
  teamId: string,
  target: ReferenceTarget,
  signal: AbortSignal,
) {
  const scopes: DashboardSubject[] = [
    { type: "personal" },
    { type: "team", id: teamId },
  ];
  const items: {
    dashboardId: string;
    dashboardName: string;
    subject: DashboardSubject;
    cardId: string;
    slotId: string;
    bindingId: string;
    operand?: string;
  }[] = [];
  let limited = false;
  for (const subject of scopes) {
    if (signal.aborted) throw Error("request_cancelled");
    try {
      const page = await runDashboardResource(env, access, "discover", {
        subject,
        limit: REFERENCE_SCAN_LIMITS.dashboardsPerScope,
      });
      if (!("items" in page) || !page.items) continue;
      for (const entry of page.items) {
        if (signal.aborted) throw Error("request_cancelled");
        if (items.length >= REFERENCE_SCAN_LIMITS.bindings) {
          limited = true;
          break;
        }
        try {
          const detail = await runDashboardResource(
            env,
            access,
            "get_resource",
            { subject, id: entry.id, view: "definition", includeConfig: true },
          );
          const parsed = dashboardConfigSchema.safeParse(
            "data" in detail && detail.data && "config" in detail.data
              ? detail.data.config
              : undefined,
          );
          if (!parsed.success) continue;
          for (const match of dashboardReferences(parsed.data, target)) {
            if (items.length >= REFERENCE_SCAN_LIMITS.bindings) {
              limited = true;
              break;
            }
            items.push({
              dashboardId: entry.id,
              dashboardName: entry.name,
              subject,
              ...match,
            });
          }
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  if (signal.aborted) throw Error("request_cancelled");
  return {
    coverage: "bounded_visible_dashboard_sample",
    complete: false,
    items,
    matchLimitReached: limited,
    limits: REFERENCE_SCAN_LIMITS,
    warning:
      "Advisory only. Other dashboards, private or inaccessible sources and references outside this sample may exist. No cascade or reservation.",
  };
}

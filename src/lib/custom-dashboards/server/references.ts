import {
  calculatedParamsSchema,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import {
  type DashboardConfig,
  dashboardConfigSchema,
  type Slot,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  isDashboardConfigV2,
  projectLegacyDashboardConfig,
} from "@/lib/custom-dashboards/contract/config-v2";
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
type DashboardReference = {
  cardId: string;
  slotId: string;
  bindingId: string;
  operand?: string;
};

/** Only known V1 definitions and referenced formula operands carry semantic
 * references. Opaque option/parameter bags are never searched for IDs. */
function addLegacySlotReferences(
  matches: DashboardReference[],
  target: ReferenceTarget,
  cardId: string,
  slotId: string,
  type: Slot["type"],
  bindings: readonly Slot["bindings"][number][],
) {
  if (!type) return;
  const definition = dataDefinition(type.definitionId);
  for (const binding of bindings) {
    if (
      definition?.params?.includes(target.type) &&
      binding.source.type === "site" &&
      binding.source.siteId === target.siteId &&
      binding.sourceParams[target.type === "goal" ? "goalId" : "funnelId"] ===
        target.id
    )
      matches.push({ cardId, slotId, bindingId: binding.id });
    if (target.type !== "goal" || type.definitionId !== "calculated") continue;
    const parsed = calculatedParamsSchema.safeParse(type.semanticParams);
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
        matches.push({ cardId, slotId, bindingId: binding.id, operand: key });
    }
  }
}

export function dashboardReferences(
  config: DashboardConfig | DashboardConfigV2,
  target: ReferenceTarget,
): DashboardReference[] {
  const matches: DashboardReference[] = [];
  if (isDashboardConfigV2(config)) {
    for (const card of config.cards) {
      const legacy = projectLegacyDashboardConfig({
        ...config,
        cards: [card],
        layout: {
          baseColumns: 6,
          items: [{ cardId: card.id, size: "cube" }],
          overrides: {},
        },
      });
      if (legacy) {
        matches.push(...dashboardReferences(legacy, target));
        continue;
      }
      const queryIds = new Set<string>();
      for (const query of card.queries) {
        if (
          query.kind === "explore" ||
          query.source.type !== "site" ||
          query.source.siteId !== target.siteId ||
          !dataDefinition(query.definitionId)?.params?.includes(target.type) ||
          query.sourceParams[target.type === "goal" ? "goalId" : "funnelId"] !==
            target.id
        )
          continue;
        queryIds.add(query.id);
        const slotId =
          card.visualization.mode === "preset"
            ? (Object.entries(card.visualization.bindings).find(([, refs]) =>
                refs.some((ref) => ref.datasetId === query.id),
              )?.[0] ?? "queries")
            : "queries";
        matches.push({ cardId: card.id, slotId, bindingId: query.id });
      }
      const projectedFormulas = new Set<string>();
      for (const node of card.transforms) {
        if (node.kind !== "formula") continue;
        if (node.params.dialect === "legacy-af") projectedFormulas.add(node.id);
        for (const output of node.params.outputs)
          for (const variable of output.variables)
            if (queryIds.has(variable.ref.datasetId))
              matches.push({
                cardId: card.id,
                slotId: node.id,
                bindingId: variable.ref.datasetId,
                operand: variable.name,
              });
      }
      // An edited Canvas card may no longer project as a whole to V1.
      // Retain recognized archived dependencies without double-counting any
      // formula that already has canonical query operands.
      for (const [slotId, slot] of Object.entries(card.legacy?.slots ?? {})) {
        if (!slot.type || !slot.unprojected?.length) continue;
        const archived = [...new Set(slot.bindingIds)].flatMap((bindingId) => {
          if (projectedFormulas.has(bindingId)) return [];
          const binding = slot.unprojected?.find(
            (item) => item.id === bindingId,
          );
          return binding ? [binding] : [];
        });
        addLegacySlotReferences(
          matches,
          target,
          card.id,
          slotId,
          slot.type,
          archived,
        );
      }
    }
    return matches;
  }
  for (const card of config.cards)
    for (const [slotId, slot] of Object.entries(card.slots))
      addLegacySlotReferences(
        matches,
        target,
        card.id,
        slotId,
        slot.type,
        slot.bindings,
      );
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
          const raw =
            "data" in detail && detail.data && "config" in detail.data
              ? detail.data.config
              : undefined;
          const v2 = dashboardConfigV2Schema.safeParse(raw);
          const parsed = v2.success ? v2 : dashboardConfigSchema.safeParse(raw);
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

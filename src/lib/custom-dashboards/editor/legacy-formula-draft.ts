import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import {
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";

type LegacyFormulaEdit =
  | { readonly ok: true; readonly card: DashboardCardV2 }
  | {
      readonly ok: false;
      readonly reason: "invalid-expression" | "not-legacy-formula";
    }
  | {
      readonly ok: false;
      readonly reason: "unbound-operand";
      readonly operand: OperandKey;
    };

/** Change only the expression; source lineage and original migration residuals are immutable here. */
export function editLegacyCanvasFormula(
  card: DashboardCardV2,
  transformId: string,
  expression: string,
): LegacyFormulaEdit {
  const transform = card.transforms.find((item) => item.id === transformId);
  const output =
    transform?.kind === "formula" && transform.params.dialect === "legacy-af"
      ? transform.params.outputs[0]
      : undefined;
  if (!output || transform?.kind !== "formula")
    return { ok: false, reason: "not-legacy-formula" };
  const parsed = parseFormula(expression);
  if (!parsed.ok || parsed.operands.length === 0)
    return { ok: false, reason: "invalid-expression" };
  const unbound = parsed.operands.find(
    (operand) => !output.variables.some(({ name }) => name === operand),
  );
  if (unbound)
    return { ok: false, reason: "unbound-operand", operand: unbound };
  if (output.expression === expression) return { ok: true, card };
  const candidate = canvasTransformSchema.safeParse({
    ...transform,
    params: { ...transform.params, outputs: [{ ...output, expression }] },
  });
  if (!candidate.success) return { ok: false, reason: "invalid-expression" };
  return {
    ok: true,
    card: {
      ...card,
      transforms: card.transforms.map((item) =>
        item.id === transformId ? candidate.data : item,
      ),
    },
  };
}

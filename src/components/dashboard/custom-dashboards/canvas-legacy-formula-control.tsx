import { useState } from "react";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";

import { MAX_FORMULA_LENGTH } from "@/lib/custom-dashboards/calc/formula";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { editLegacyCanvasFormula } from "@/lib/custom-dashboards/editor/legacy-formula-draft";
import type { AppMessages } from "@/lib/i18n/messages";

import type { SourceCatalog } from "./source-catalog";

type Formula = Extract<
  DashboardCardV2["transforms"][number],
  { kind: "formula" }
>;

export function CanvasLegacyFormulaControl({
  card,
  transform,
  catalog,
  messages,
  onChange,
}: {
  readonly card: DashboardCardV2;
  readonly transform: Formula;
  readonly catalog: SourceCatalog;
  readonly messages: AppMessages;
  readonly onChange: (card: DashboardCardV2) => void;
}) {
  const editor = messages.customDashboards.editor;
  const output = transform.params.outputs[0];
  // Only text that cannot be applied is held here; otherwise the input follows
  // the card, so undo and redo show in it.
  const [rejected, setRejected] = useState<{ text: string; issue: string }>();
  if (!output || transform.params.dialect !== "legacy-af") return null;
  const issue = rejected?.issue;
  const apply = (expression: string) => {
    const result = editLegacyCanvasFormula(card, transform.id, expression);
    if (result.ok) {
      setRejected(undefined);
      onChange(result.card);
    } else
      setRejected({
        text: expression,
        issue: `${editor.formulaInvalid}${result.reason === "unbound-operand" ? ` (${result.operand})` : ""}`,
      });
  };
  const hintId = `canvas-af-hint-${card.id}-${transform.id}`;
  return (
    <section
      className="min-w-0 space-y-3 border border-border p-3"
      aria-label={editor.calculation}
    >
      <Label className="grid content-start gap-1.5">
        <span>{editor.formula}</span>
        <Input
          className="font-mono"
          aria-describedby={hintId}
          aria-invalid={Boolean(issue)}
          value={rejected?.text ?? output.expression}
          maxLength={MAX_FORMULA_LENGTH}
          onChange={(event) => apply(event.target.value)}
        />
      </Label>
      <p id={hintId} className="text-xs text-muted-foreground">
        {editor.formulaHint}
      </p>
      <dl className="space-y-1 text-xs" aria-label={editor.operands}>
        {output.variables.map(({ name, ref }) => {
          const query = card.queries.find(({ id }) => id === ref.datasetId);
          const field =
            query?.kind === "fixed" ? query.definitionId : ref.fieldId;
          return (
            <div className="flex min-w-0 gap-2" key={name}>
              <dt className="shrink-0 font-mono">{name}</dt>
              <dd className="min-w-0 break-words text-muted-foreground">
                {query
                  ? `${catalog.label(query.source)} · ${field}`
                  : `${ref.datasetId} · ${field}`}
              </dd>
            </div>
          );
        })}
      </dl>
      {issue ? (
        <p role="alert" className="text-xs text-destructive">
          {issue}
        </p>
      ) : null}
    </section>
  );
}

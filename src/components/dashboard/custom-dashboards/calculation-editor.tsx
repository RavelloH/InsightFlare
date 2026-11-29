import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiAddLine, RiDeleteBinLine } from "@remixicon/react";

import {
  CALCULATED_DEFINITION_ID,
  type CalculatedParams,
  calculatedParamsSchema,
  FORMULA_PRESETS,
  OPERAND_KEYS,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import type { AppMessages } from "@/lib/i18n/messages";

import type { SourceCatalog } from "./source-catalog";

export interface OperandDraft {
  readonly key: OperandKey;
  readonly definitionId: string;
  readonly filterDsl: string;
  /** "inherit" or "site:<id>". */
  readonly source: string;
}

export interface CalcDraft {
  readonly operands: readonly OperandDraft[];
  readonly formula: string;
  readonly formatKind: CalculatedParams["format"]["kind"];
  readonly decimals: number;
  readonly polarity: CalculatedParams["polarity"];
}

/** Operands are plain scalar data; calculations never nest. */
export function operandDefinitions(): string[] {
  return definitionsForShape("scalar")
    .filter(
      (definition) =>
        definition.id !== CALCULATED_DEFINITION_ID &&
        !definition.realtime &&
        !definition.params?.includes("goal"),
    )
    .map((definition) => definition.id);
}

export function emptyCalcDraft(): CalcDraft {
  return {
    operands: [
      {
        key: "A",
        definitionId: "traffic.visitors",
        filterDsl: "",
        source: "inherit",
      },
      {
        key: "B",
        definitionId: "traffic.visitors",
        filterDsl: "",
        source: "inherit",
      },
    ],
    formula: FORMULA_PRESETS.ratio,
    formatKind: "percent",
    decimals: 1,
    polarity: "neutral",
  };
}

export function calcDraftFromParams(value: unknown): CalcDraft {
  const parsed = calculatedParamsSchema.safeParse(value);
  if (!parsed.success) return emptyCalcDraft();
  const params = parsed.data;
  return {
    operands: OPERAND_KEYS.flatMap((key) => {
      const operand = params.operands[key];
      return operand
        ? [
            {
              key,
              definitionId: operand.definitionId,
              filterDsl: operand.filterDsl,
              source:
                operand.source === "inherit"
                  ? "inherit"
                  : operand.source.type === "site"
                    ? `site:${operand.source.siteId}`
                    : "inherit",
            },
          ]
        : [];
    }),
    formula: params.formula,
    formatKind: params.format.kind,
    decimals: params.format.decimals,
    polarity: params.polarity,
  };
}

export function calcParamsFromDraft(draft: CalcDraft): Record<string, unknown> {
  return {
    operands: Object.fromEntries(
      draft.operands.map((operand) => [
        operand.key,
        {
          definitionId: operand.definitionId,
          semanticParams: {},
          filterDsl: operand.filterDsl,
          source: operand.source.startsWith("site:")
            ? { type: "site", siteId: operand.source.slice(5) }
            : "inherit",
        },
      ]),
    ),
    formula: draft.formula,
    format: { kind: draft.formatKind, decimals: draft.decimals },
    polarity: draft.polarity,
  };
}

function Field({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function CalculationEditor({
  value,
  onChange,
  catalog,
  messages,
}: {
  readonly value: CalcDraft;
  readonly onChange: (value: CalcDraft) => void;
  readonly catalog: SourceCatalog;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards;
  const editor = copy.editor;
  const definitions = copy.definitions as Record<string, string>;
  const parsed = parseFormula(value.formula);
  const nextKey = OPERAND_KEYS.find(
    (key) => !value.operands.some((operand) => operand.key === key),
  );
  const updateOperand = (key: OperandKey, patch: Partial<OperandDraft>) =>
    onChange({
      ...value,
      operands: value.operands.map((operand) =>
        operand.key === key ? { ...operand, ...patch } : operand,
      ),
    });
  const presets: [keyof typeof FORMULA_PRESETS, string][] = [
    ["ratio", editor.presetRatio],
    ["share", editor.presetShare],
    ["difference", editor.presetDifference],
    ["sum", editor.presetSum],
    ["relativeChange", editor.presetRelativeChange],
  ];
  return (
    <div className="space-y-3 border border-border p-3">
      <h4 className="text-xs font-medium">{editor.operands}</h4>
      {/* Adding or removing an operand resizes the list smoothly. */}
      <AutoResizer initial={false} duration={0.2}>
        <div className="space-y-3">
          {value.operands.map((operand) => (
            <div key={operand.key} className="flex items-start gap-2">
              <span className="mt-7 w-4 shrink-0 font-mono text-sm font-semibold">
                {operand.key}
              </span>
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                <Field
                  label={editor.metric}
                  value={operand.definitionId}
                  options={operandDefinitions().map((id) => ({
                    value: id,
                    label: definitions[id] ?? id,
                  }))}
                  onChange={(definitionId) =>
                    updateOperand(operand.key, { definitionId })
                  }
                />
                <div className="min-w-0 space-y-1.5">
                  <Label>{editor.operandSource}</Label>
                  <Select
                    value={operand.source}
                    onValueChange={(source) =>
                      updateOperand(operand.key, { source })
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inherit">
                        {editor.operandInherit}
                      </SelectItem>
                      {catalog.teams.map((team) => (
                        <SelectGroup key={team.id}>
                          {catalog.teams.length > 1 ? (
                            <SelectLabel>{team.name}</SelectLabel>
                          ) : null}
                          {catalog.sites
                            .filter((site) => site.teamId === team.id)
                            .map((site) => (
                              <SelectItem
                                key={site.id}
                                value={`site:${site.id}`}
                              >
                                {site.name}
                              </SelectItem>
                            ))}
                        </SelectGroup>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>{editor.filterDsl}</Label>
                  <Input
                    className="font-mono"
                    value={operand.filterDsl}
                    placeholder={editor.filterDslPlaceholder}
                    onChange={(event) =>
                      updateOperand(operand.key, {
                        filterDsl: event.target.value,
                      })
                    }
                  />
                </div>
              </div>
              {value.operands.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="mt-7"
                  aria-label={editor.removeSource}
                  onClick={() =>
                    onChange({
                      ...value,
                      operands: value.operands.filter(
                        (item) => item.key !== operand.key,
                      ),
                    })
                  }
                >
                  <RiDeleteBinLine />
                </Button>
              ) : null}
            </div>
          ))}
          {nextKey ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onChange({
                  ...value,
                  operands: [
                    ...value.operands,
                    {
                      key: nextKey,
                      definitionId: "traffic.visitors",
                      filterDsl: "",
                      source: "inherit",
                    },
                  ],
                })
              }
            >
              <RiAddLine data-icon="inline-start" />
              {editor.addOperand}
            </Button>
          ) : null}
        </div>
      </AutoResizer>

      <div className="space-y-1.5">
        <Label htmlFor="calc-formula">{editor.formula}</Label>
        <div className="flex flex-wrap gap-1">
          {presets.map(([key, label]) => (
            <Button
              key={key}
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                onChange({
                  ...value,
                  formula: FORMULA_PRESETS[key],
                  formatKind:
                    key === "share" || key === "relativeChange"
                      ? "percent"
                      : value.formatKind,
                })
              }
            >
              {label}
            </Button>
          ))}
        </div>
        <Input
          id="calc-formula"
          className="font-mono"
          maxLength={200}
          value={value.formula}
          aria-invalid={!parsed.ok}
          onChange={(event) =>
            onChange({ ...value, formula: event.target.value })
          }
        />
        <p
          className={
            parsed.ok
              ? "text-xs text-muted-foreground"
              : "text-xs text-destructive"
          }
        >
          {parsed.ok ? editor.formulaHint : editor.formulaInvalid}
        </p>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        <Field
          label={editor.format}
          value={value.formatKind}
          options={[
            { value: "number", label: editor.formatNumber },
            { value: "decimal", label: editor.formatDecimal },
            { value: "percent", label: editor.formatPercent },
            { value: "duration", label: editor.formatDuration },
          ]}
          onChange={(formatKind) =>
            onChange({
              ...value,
              formatKind: formatKind as CalcDraft["formatKind"],
            })
          }
        />
        <Field
          label={editor.decimals}
          value={String(value.decimals)}
          options={[0, 1, 2, 3, 4].map((digits) => ({
            value: String(digits),
            label: String(digits),
          }))}
          onChange={(decimals) =>
            onChange({ ...value, decimals: Number(decimals) })
          }
        />
        <Field
          label={editor.polarity}
          value={value.polarity}
          options={[
            { value: "neutral", label: editor.polarityNeutral },
            { value: "higher-better", label: editor.polarityHigher },
            { value: "lower-better", label: editor.polarityLower },
          ]}
          onChange={(polarity) =>
            onChange({
              ...value,
              polarity: polarity as CalcDraft["polarity"],
            })
          }
        />
      </div>
    </div>
  );
}

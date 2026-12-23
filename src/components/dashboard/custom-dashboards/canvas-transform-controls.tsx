import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiAddLine, RiDeleteBinLine, RiEditLine } from "@remixicon/react";

import {
  canCastCanvasColumn,
  canvasAppendOrigin,
  type CanvasTransform,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import type {
  DashboardCardV2,
  PrivateCanvasPreviewCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { EditorIssueList, schemaIssues } from "./canvas-editor-issues";
import {
  type BindableField,
  scopedVisitDifference,
} from "./canvas-editor-model";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { CanvasLegacyFormulaControl } from "./canvas-legacy-formula-control";
import { Parameters } from "./canvas-transform-parameters";
import type { Copy, Kind, Step } from "./canvas-transform-parts";
import {
  initial,
  isLegacyFormula,
  KINDS,
  patch,
  Pick,
} from "./canvas-transform-parts";
import type { SourceCatalog } from "./source-catalog";

type TransformControlsProps = {
  readonly fields: readonly BindableField[];
  readonly locale: Locale;
  /** Names a query or step the way the form does, instead of by its ID. */
  readonly datasetLabel?: (id: string) => string;
  readonly onChange: (transforms: CanvasTransform[]) => void;
} & (
  | {
      readonly scope?: "portable";
      readonly card: DashboardCardV2;
      /** Needed to edit formulas carried over from classic cards. */
      readonly catalog?: SourceCatalog;
      readonly onCardChange?: (card: DashboardCardV2) => void;
    }
  | {
      readonly scope: "scoped-project";
      readonly card: PrivateCanvasPreviewCard;
    }
);

type ScopedDifferenceControls = {
  readonly scope: "scoped-alignment";
  readonly card: PrivateCanvasPreviewCard;
  readonly locale: Locale;
  readonly sourceLabels: readonly [string, string];
  readonly orderLabel: string;
  readonly onChange: (transforms: CanvasTransform[]) => void;
};

export function CanvasTransformControls(
  props: TransformControlsProps | ScopedDifferenceControls,
) {
  return props.scope === "scoped-alignment" ? (
    <ScopedDifferenceTransforms {...props} />
  ) : (
    <EditableCanvasTransforms {...props} />
  );
}

function ScopedDifferenceTransforms({
  card,
  locale,
  sourceLabels,
  orderLabel,
  onChange,
}: ScopedDifferenceControls) {
  const diff = scopedVisitDifference(card);
  if (!diff) return null;
  const { align, formula, output } = diff;
  const copy = getRuntimeMessages(locale).customDashboards.canvas.transforms;
  const imported = align.params.rightFields?.[0];
  const rightField = imported?.as ?? imported?.fieldId;
  const a = output.variables.find((v) => v.name === "a");
  const b = output.variables.find((v) => v.name === "b");
  if (!a || !b) return null;
  const firstSourceId = card.queries[0]?.id;
  const originalLeft = card.transforms.find(
    (node) => node.id === align.inputs[0],
  );
  const leftIsFirst =
    (originalLeft?.inputs[0] ?? align.inputs[0]) === firstSourceId;
  const first = (a.ref.fieldId !== rightField) === leftIsFirst;
  return (
    <div className="grid gap-3">
      {card.transforms.map((step, index) => (
        <Row
          key={step.id}
          id={step.id}
          className="grid gap-2 border border-border px-3 py-2"
        >
          <span className="text-sm font-medium">
            {formatI18nTemplate(copy.stepLabel, { index: index + 1 })} ·{" "}
            {copy[step.kind as Kind]}
          </span>
          {step.kind === "project" && (
            <span className="text-xs text-muted-foreground">
              {step.params.fields[0]?.label}
            </span>
          )}
          {step.kind === "align" && (
            <span className="text-xs text-muted-foreground">
              {sourceLabels.join(" + ")}
            </span>
          )}
          {step.kind === "formula" && (
            <Pick
              label={orderLabel}
              value={first ? "first" : "second"}
              options={[
                {
                  value: "first",
                  label: `${sourceLabels[0]} − ${sourceLabels[1]}`,
                },
                {
                  value: "second",
                  label: `${sourceLabels[1]} − ${sourceLabels[0]}`,
                },
              ]}
              onChange={(value) => {
                if ((value === "first") === first) return;
                onChange(
                  card.transforms.map((node) =>
                    node.id === formula.id
                      ? {
                          ...formula,
                          params: {
                            ...formula.params,
                            outputs: [
                              {
                                ...output,
                                variables: output.variables.map((v) => ({
                                  ...v,
                                  ref: v.name === "a" ? b.ref : a.ref,
                                })),
                              },
                            ],
                          },
                        }
                      : node,
                  ),
                );
              }}
            />
          )}
        </Row>
      ))}
    </div>
  );
}

function EditableCanvasTransforms(props: TransformControlsProps) {
  const { card, fields, locale, datasetLabel = (id) => id, onChange } = props;
  const portable = props.scope !== "scoped-project" ? props : null;
  const kinds: readonly Kind[] = portable ? KINDS : ["project"];
  const messages: AppMessages = getRuntimeMessages(locale);
  const all = messages.customDashboards.canvas.transforms;
  const copy: Copy = (key) => all[key];
  const [draft, set] = useState<Step>();
  const [editing, setEditing] = useState<number>();
  const [issues, setIssues] = useState<ReturnType<typeof schemaIssues>>([]);
  const position = editing ?? card.transforms.length;
  const available = [
    ...card.queries,
    ...card.transforms.slice(0, position),
  ].map((item) => item.id);
  const inputOptions = available.map((id) => ({
    value: id,
    label: datasetLabel(id),
  }));
  const queryIds = card.queries.map((q) => q.id);
  const prior = card.transforms.slice(0, position);
  const appendSources =
    portable && draft
      ? new Map(
          available.map(
            (id) => [id, canvasAppendOrigin(id, queryIds, prior)] as const,
          ),
        )
      : undefined;
  const sameOrigin = (a: string | undefined, b: string | undefined) => {
    const origin = a && appendSources?.get(a);
    return Boolean(origin && b && a !== b && origin === appendSources?.get(b));
  };
  // Named inputs stay distinguishable, so they can come from separate queries.
  const appendable = (
    step: Step,
    left: string | undefined,
    right: string | undefined,
  ) =>
    step.kind === "union" && step.params.source
      ? Boolean(left && right && left !== right)
      : sameOrigin(left, right);
  const begin = (index?: number, step?: Step) => {
    setIssues([]);
    setEditing(index);
    set(
      step ??
        initial(portable ? "formula" : "project", newEditorId("calc"), [
          card.transforms.at(-1)?.id ?? card.queries[0]?.id ?? "",
        ]),
    );
  };
  const apply = () => {
    if (!draft) return;
    if (
      draft.kind === "union" &&
      !appendable(draft, draft.inputs[0], draft.inputs[1])
    ) {
      setIssues([{ where: copy("input"), what: copy("appendInputs") }]);
      return;
    }
    const parsed = canvasTransformSchema.safeParse(draft);
    if (!parsed.success) {
      // Inside one step, "settings" adds nothing to where a problem is.
      setIssues(
        schemaIssues(
          parsed.error.issues.map((issue) => ({
            ...issue,
            path: issue.path[0] === "params" ? issue.path.slice(1) : issue.path,
          })),
          locale,
        ),
      );
      return;
    }
    if (draft.inputs.some((input) => !available.includes(input))) {
      setIssues([{ where: copy("input"), what: copy("inputMissing") }]);
      return;
    }
    if (parsed.data.kind === "cast") {
      const { fieldId, as, mode } = parsed.data.params;
      const inputFields = fields.filter((f) => f.datasetId === draft.inputs[0]);
      const source = inputFields.find(({ column }) => column.id === fieldId);
      if (
        source?.column.unit !== undefined &&
        !canCastCanvasColumn(source.column, mode)
      ) {
        setIssues([
          { where: copy("castMode"), what: copy("castIncompatible") },
        ]);
        return;
      }
      if (
        as === fieldId ||
        inputFields.some(({ column }) => column.id === as)
      ) {
        setIssues([{ where: copy("outputName"), what: copy("castNameUsed") }]);
        return;
      }
    }
    let applied = parsed.data;
    if (!portable) {
      if (applied.kind !== "project" || applied.params.fields.length !== 1)
        return;
      const [field] = applied.params.fields;
      if (field?.fieldId !== "views" || !field.label?.trim()) {
        setIssues([
          {
            where: copy("displayName"),
            what: messages.customDashboards.canvas.editor
              .scopedProjectIncomplete,
          },
        ]);
        return;
      }
      applied = {
        ...applied,
        params: {
          fields: [
            {
              ...field,
              as: field.as ?? "projected-views",
              label: field.label.trim(),
            },
          ],
        },
      };
    }
    onChange(
      editing === undefined
        ? [...card.transforms, applied]
        : patch(card.transforms, editing, applied),
    );
    setIssues([]);
    set(undefined);
  };
  const changeKind = (value: string) => {
    const kind = kinds.find((item) => item === value);
    if (!draft || !kind) return;
    setIssues([]);
    if (kind === "union") {
      const first = [draft.inputs[0], ...available].find((left) =>
        available.some((right) => sameOrigin(left, right)),
      );
      set(
        first
          ? initial(kind, draft.id, [first])
          : {
              id: draft.id,
              kind,
              inputs: draft.inputs.slice(0, 1),
              params: {
                mode: "append",
                source: { as: "source", labels: ["", ""] },
              },
            },
      );
      return;
    }
    if (kind === "gapFill") {
      const query = [draft.inputs[0], ...queryIds].find(
        (id) => id !== undefined && queryIds.includes(id),
      );
      set(initial(kind, draft.id, query ? [query] : []));
      return;
    }
    set(initial(kind, draft.id, draft.inputs));
  };
  const setInput = (index: number, id: string) => {
    if (!draft) return;
    const inputs = [...draft.inputs];
    inputs[index] = id;
    if (
      draft.kind === "union" &&
      index === 0 &&
      !appendable(draft, id, inputs[1])
    ) {
      set({ ...draft, inputs: [id] });
      return;
    }
    if (draft.kind === "formula")
      set({
        ...draft,
        inputs: [id],
        params: {
          ...draft.params,
          outputs: draft.params.outputs.map((out) => ({
            ...out,
            variables: out.variables.map((v) =>
              v.ref.datasetId === draft.id
                ? v
                : { ...v, ref: { datasetId: id, fieldId: "" } },
            ),
          })),
        },
      });
    else set({ ...draft, inputs } as Step);
  };
  const kindLabel = (kind: string) =>
    KINDS.some((item) => item === kind) ? copy(kind as Kind) : kind;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Growing
        className="grid gap-3"
        empty={!card.transforms.length}
        pull="-mt-3"
      >
        {card.transforms.map((t, i) =>
          isLegacyFormula(t) && t.kind === "formula" ? (
            <Row key={t.id} id={t.id} className="grid min-w-0 gap-2">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {formatI18nTemplate(copy("stepLabel"), { index: i + 1 })} ·{" "}
                  {copy("formula")}
                </span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`${copy("remove")} · ${datasetLabel(t.id)}`}
                  onClick={() =>
                    onChange(card.transforms.filter((_, j) => j !== i))
                  }
                >
                  <RiDeleteBinLine />
                </Button>
              </div>
              {portable?.catalog && portable.onCardChange ? (
                <CanvasLegacyFormulaControl
                  card={portable.card}
                  transform={t}
                  catalog={portable.catalog}
                  messages={messages}
                  onChange={portable.onCardChange}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t.params.outputs[0]?.expression}
                </p>
              )}
            </Row>
          ) : editing === i && draft ? null : (
            <Row
              key={t.id}
              id={t.id}
              className="flex min-w-0 items-center gap-2 border border-border px-3 py-2"
            >
              <div className="grid min-w-0 grow gap-0.5">
                <span className="truncate text-sm">
                  {formatI18nTemplate(copy("stepLabel"), { index: i + 1 })} ·{" "}
                  {kindLabel(t.kind)}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {formatI18nTemplate(copy("summary"), {
                    input: t.inputs.map(datasetLabel).join(" + "),
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={Boolean(draft)}
                onClick={() => begin(i, t)}
              >
                <RiEditLine data-icon="inline-start" />
                {copy("edit")}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`${copy("remove")} · ${datasetLabel(t.id)}`}
                onClick={() => {
                  if (draft) set(undefined);
                  onChange(card.transforms.filter((_, j) => j !== i));
                }}
              >
                <RiDeleteBinLine />
              </Button>
            </Row>
          ),
        )}
      </Growing>
      <Reveal id={draft ? `draft-${editing ?? "new"}` : "idle"}>
        {draft ? (
          <div className="flex min-w-0 flex-col gap-4 border border-border p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Pick
                label={copy("type")}
                value={draft.kind}
                options={kinds.map((kind) => ({
                  value: kind,
                  label: copy(kind),
                }))}
                onChange={changeKind}
              />
              <Pick
                label={
                  draft.kind === "align" || draft.kind === "union"
                    ? copy("leftInput")
                    : copy("input")
                }
                value={draft.inputs[0] ?? ""}
                options={
                  draft.kind === "union"
                    ? inputOptions.filter((o) =>
                        available.some((id) => appendable(draft, o.value, id)),
                      )
                    : draft.kind === "gapFill"
                      ? inputOptions.filter((o) => queryIds.includes(o.value))
                      : inputOptions
                }
                onChange={(id) => setInput(0, id)}
              />
              {draft.kind === "align" || draft.kind === "union" ? (
                <Pick
                  label={copy("rightInput")}
                  value={draft.inputs[1] ?? ""}
                  options={
                    draft.kind === "union"
                      ? inputOptions.filter((o) =>
                          appendable(draft, draft.inputs[0], o.value),
                        )
                      : inputOptions
                  }
                  onChange={(id) => setInput(1, id)}
                />
              ) : null}
              {draft.kind === "seriesSplit" ? (
                <Pick
                  label={copy("rankingInput")}
                  value={draft.inputs[1] ?? "none"}
                  options={[
                    { value: "none", label: copy("rankingSame") },
                    ...inputOptions.filter(
                      (option) => option.value !== draft.inputs[0],
                    ),
                  ]}
                  onChange={(id) =>
                    set(
                      id === "none"
                        ? {
                            ...draft,
                            inputs: draft.inputs.slice(0, 1),
                            params: { ...draft.params, ranking: undefined },
                          }
                        : {
                            ...draft,
                            inputs: [draft.inputs[0] ?? "", id],
                            params: {
                              ...draft.params,
                              ranking: draft.params.ranking ?? {
                                seriesField: "",
                                weightField: "",
                              },
                            },
                          },
                    )
                  }
                />
              ) : null}
            </div>
            <Reveal id={draft.kind} className="grid gap-4">
              <p className="text-xs text-muted-foreground">
                {all.about[draft.kind]}
                {draft.kind === "union" ||
                fields.some((f) => f.datasetId === draft.inputs[0])
                  ? ""
                  : ` ${copy("fieldHints")}`}
              </p>
              <Parameters
                draft={draft}
                set={set}
                fields={fields}
                copy={copy}
                options={all.options}
                datasetLabel={datasetLabel}
                singleProjectField={!portable}
              />
            </Reveal>
            <Reveal
              id={issues.length ? "issues" : "clean"}
              empty={!issues.length}
              pull="-mt-4"
            >
              <EditorIssueList issues={issues} locale={locale} showDetail />
            </Reveal>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={apply}>
                {editing === undefined ? copy("apply") : copy("save")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setIssues([]);
                  set(undefined);
                }}
              >
                {copy("cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                card.transforms.length >= (portable ? 16 : 1) ||
                !card.queries.length
              }
              onClick={() => begin()}
            >
              <RiAddLine data-icon="inline-start" />
              {copy("add")}
            </Button>
          </div>
        )}
      </Reveal>
    </div>
  );
}

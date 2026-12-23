import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiAddLine, RiDeleteBinLine, RiEditLine } from "@remixicon/react";

import {
  canCastCanvasColumn,
  canvasAppendOrigin,
  type CanvasTransform,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { EditorIssueList, schemaIssues } from "./canvas-editor-issues";
import type { BindableField } from "./canvas-editor-model";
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
  readonly card: DashboardCardV2;
  readonly fields: readonly BindableField[];
  readonly locale: Locale;
  /** Names a query or step the way the form does, instead of by its ID. */
  readonly datasetLabel?: (id: string) => string;
  readonly onChange: (transforms: CanvasTransform[]) => void;
  /** Needed to edit formulas carried over from classic cards. */
  readonly catalog?: SourceCatalog;
  readonly onCardChange?: (card: DashboardCardV2) => void;
};

export function CanvasTransformControls({
  card,
  fields,
  locale,
  datasetLabel = (id) => id,
  onChange,
  catalog,
  onCardChange,
}: TransformControlsProps) {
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
  const appendSources = draft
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
        initial("formula", newEditorId("calc"), [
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
    const applied = parsed.data;
    onChange(
      editing === undefined
        ? [...card.transforms, applied]
        : patch(card.transforms, editing, applied),
    );
    setIssues([]);
    set(undefined);
  };
  const changeKind = (value: string) => {
    const kind = KINDS.find((item) => item === value);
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
              {catalog && onCardChange ? (
                <CanvasLegacyFormulaControl
                  card={card}
                  transform={t}
                  catalog={catalog}
                  messages={messages}
                  onChange={onCardChange}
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
                options={KINDS.map((kind) => ({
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
              disabled={card.transforms.length >= 16 || !card.queries.length}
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

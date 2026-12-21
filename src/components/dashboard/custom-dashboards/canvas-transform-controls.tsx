import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiAddLine, RiDeleteBinLine, RiEditLine } from "@remixicon/react";

import {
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

export function CanvasTransformControls(props: TransformControlsProps) {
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
    set(initial(kind, draft.id, draft.inputs));
  };
  const setInput = (index: number, id: string) => {
    if (!draft) return;
    const inputs = [...draft.inputs];
    inputs[index] = id;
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
                  draft.kind === "align" ? copy("leftInput") : copy("input")
                }
                value={draft.inputs[0] ?? ""}
                options={inputOptions}
                onChange={(id) => setInput(0, id)}
              />
              {draft.kind === "align" ? (
                <Pick
                  label={copy("rightInput")}
                  value={draft.inputs[1] ?? ""}
                  options={inputOptions}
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
                {fields.some((f) => f.datasetId === draft.inputs[0])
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

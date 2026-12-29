import { type ReactNode } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RiAddLine } from "@remixicon/react";

import type { DatasetColumn } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { RenderFamily } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { Copy } from "./canvas-editor-fields";
import { autoBindVisual, changeCanvasPreset } from "./canvas-editor-model";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { FieldDisplay } from "./canvas-field-display";
import { AdvancedOptions } from "./canvas-form-parts";
import { CanvasTransformControls } from "./canvas-transform-controls";
import {
  CanvasPresetControls,
  CanvasSpecControls,
  makeCanvasSpec,
} from "./canvas-visual-controls";
import { FormSection } from "./card-editor-frame";
import type { SourceCatalog } from "./source-catalog";

type Visual = DashboardCardV2["visualization"];
type Field = { readonly datasetId: string; readonly column: DatasetColumn };

/** The card's data: its main query. More queries follow in the pipeline. */
export function DataSection({
  card,
  presetId,
  renderQuery,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly presetId: string | undefined;
  readonly renderQuery: (
    query: DashboardCardV2["queries"][number],
    index: number,
  ) => ReactNode;
  readonly copy: Copy;
}) {
  return (
    <FormSection title={copy("sources")} divided={false} section="data">
      <Reveal
        id={card.queries.length ? "has-data" : "no-data"}
        empty={card.queries.length > 0}
        pull="-mt-4"
      >
        {card.queries.length ? null : (
          <p className="text-xs text-muted-foreground">
            {presetId === "text"
              ? copy("textNeedsNoData")
              : copy("previewNeedsQuery")}
          </p>
        )}
      </Reveal>
      {card.queries[0] ? renderQuery(card.queries[0], 0) : null}
    </FormSection>
  );
}

/** The chart's own options, shown directly. */
export function StyleSection({
  visual,
  locale,
  onChange,
  copy,
}: {
  readonly visual: Visual;
  readonly locale: Locale;
  readonly onChange: (visual: Visual) => void;
  readonly copy: Copy;
}) {
  const styled = visual.mode === "preset" && visual.presetId !== "text";
  return (
    <Reveal
      id={styled ? visual.presetId : "no-style"}
      empty={!styled}
      pull="-mt-5"
    >
      {styled && visual.mode === "preset" ? (
        <FormSection title={copy("style")} section="style">
          <CanvasPresetControls
            visual={visual}
            locale={locale}
            onChange={onChange}
          />
        </FormSection>
      ) : null}
    </Reveal>
  );
}

/**
 * More data for the card: further queries are shown directly; the steps that
 * combine them sit under the section's advanced options.
 */
export function PipelineSection({
  card,
  shown,
  canAddQuery,
  renderQuery,
  onAddQuery,
  advancedOpen,
  onAdvancedOpenChange,
  fields,
  locale,
  catalog,
  datasetLabel,
  onTransformsChange,
  onCardChange,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly shown: boolean;
  readonly canAddQuery: boolean;
  readonly renderQuery: (
    query: DashboardCardV2["queries"][number],
    index: number,
  ) => ReactNode;
  readonly onAddQuery: () => void;
  readonly advancedOpen: boolean;
  readonly onAdvancedOpenChange: (open: boolean) => void;
  readonly fields: readonly Field[];
  readonly locale: Locale;
  readonly catalog: SourceCatalog;
  readonly datasetLabel: (id: string) => string;
  readonly onTransformsChange: (
    transforms: DashboardCardV2["transforms"],
  ) => void;
  readonly onCardChange: (card: DashboardCardV2) => void;
  readonly copy: Copy;
}) {
  return (
    <Reveal id={shown ? "pipeline" : "no-pipeline"} empty={!shown} pull="-mt-5">
      {shown ? (
        <FormSection
          title={copy("pipeline")}
          section="pipeline"
          action={
            <span className="truncate text-xs text-muted-foreground">
              {formatI18nTemplate(copy("pipelineSummary"), {
                queries: card.queries.length,
                steps: card.transforms.length,
              })}
            </span>
          }
        >
          <Growing
            className="grid gap-4"
            empty={card.queries.length < 2}
            pull="-mt-4"
          >
            {card.queries.slice(1).map((query, index) => (
              <Row key={query.id} id={query.id}>
                {renderQuery(query, index + 1)}
              </Row>
            ))}
          </Growing>
          {canAddQuery && card.queries.length < 32 ? (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onAddQuery}
              >
                <RiAddLine data-icon="inline-start" />
                {copy("addQuery")}
              </Button>
            </div>
          ) : null}
          {card.queries.length ? (
            <AdvancedOptions
              label={copy("advancedOptions")}
              open={advancedOpen}
              onOpenChange={onAdvancedOpenChange}
            >
              <div className="grid gap-1">
                <h4 className="text-xs font-medium">{copy("transforms")}</h4>
                <p className="text-xs text-muted-foreground">
                  {copy("transformsHint")}
                </p>
              </div>
              <CanvasTransformControls
                card={card}
                fields={fields}
                locale={locale}
                datasetLabel={datasetLabel}
                catalog={catalog}
                onChange={onTransformsChange}
                onCardChange={onCardChange}
              />
            </AdvancedOptions>
          ) : null}
        </FormSection>
      ) : null}
    </Reveal>
  );
}

/** How each bound field is named and written. */
export function FieldDisplaySection({
  visual,
  fields,
  datasetLabel,
  locale,
  onChange,
  copy,
}: {
  readonly visual: Visual;
  readonly fields: readonly Field[];
  readonly datasetLabel: (id: string) => string;
  readonly locale: Locale;
  readonly onChange: (visual: Visual) => void;
  readonly copy: Copy;
}) {
  const shown =
    visual.mode === "preset" &&
    visual.presetId !== "text" &&
    Object.values(visual.bindings).some((refs) => refs.length);
  return (
    <Reveal
      id={shown ? "field-display" : "no-field-display"}
      empty={!shown}
      pull="-mt-5"
    >
      {shown && visual.mode === "preset" ? (
        <FormSection title={copy("fieldDisplay")} section="field-display">
          <FieldDisplay
            visual={visual}
            fields={fields}
            datasetLabel={datasetLabel}
            locale={locale}
            onChange={onChange}
          />
        </FormSection>
      ) : null}
    </Reveal>
  );
}

/**
 * Custom layers for cartesian charts: the layers themselves are shown
 * directly; facets, selection and scales sit under advanced options.
 */
export function LayersSection({
  visual,
  family,
  fields,
  datasetLabel,
  locale,
  onChange,
  copy,
}: {
  readonly visual: Visual;
  readonly family: RenderFamily | undefined;
  readonly fields: readonly Field[];
  readonly datasetLabel: (id: string) => string;
  readonly locale: Locale;
  readonly onChange: (visual: Visual) => void;
  readonly copy: Copy;
}) {
  const shown = family === "cartesian";
  return (
    <Reveal id={shown ? "layers-on" : "layers-off"} empty={!shown} pull="-mt-5">
      {shown ? (
        <FormSection title={copy("customLayers")} section="layers">
          {visual.mode === "spec" ? (
            <>
              <CanvasSpecControls
                visual={visual}
                fields={fields}
                datasetLabel={datasetLabel}
                locale={locale}
                onChange={onChange}
                advanced={(children) => (
                  <AdvancedOptions
                    label={copy("advancedOptions")}
                    defaultOpen={
                      visual.composition.kind !== "single" ||
                      visual.interaction.selection !== "none" ||
                      visual.scales.length > 0
                    }
                  >
                    {children}
                  </AdvancedOptions>
                )}
              />
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    onChange(
                      autoBindVisual(
                        changeCanvasPreset(visual, visual.presetHint ?? "line"),
                        fields,
                        "all",
                      ),
                    )
                  }
                >
                  {copy("backToPreset")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="-mt-2 text-xs text-muted-foreground">
                {copy("customLayersHint")}
              </p>
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const spec = makeCanvasSpec(visual);
                    if (spec) onChange(spec);
                  }}
                >
                  {copy("showType")}
                </Button>
              </div>
            </>
          )}
        </FormSection>
      ) : null}
    </Reveal>
  );
}

/** Title, description and, for the text card, its text. */
export function BasicsSection({
  card,
  titlePlaceholder,
  labels,
  onCardChange,
  copy,
}: {
  readonly card: DashboardCardV2;
  readonly titlePlaceholder: string;
  readonly labels: { readonly section: string; readonly title: string };
  readonly onCardChange: (card: DashboardCardV2) => void;
  readonly copy: Copy;
}) {
  const visual = card.visualization;
  const text = visual.mode === "preset" && visual.presetId === "text";
  return (
    <FormSection title={labels.section} section="basics">
      <div className="grid gap-3 sm:grid-cols-2">
        <Label className="grid content-start gap-1.5">
          <span>{labels.title}</span>
          <Input
            value={card.title}
            maxLength={120}
            placeholder={titlePlaceholder}
            onChange={(event) =>
              onCardChange({ ...card, title: event.target.value })
            }
          />
        </Label>
        <Label className="grid content-start gap-1.5">
          <span>{copy("descriptionLabel")}</span>
          <Input
            value={card.description}
            maxLength={500}
            onChange={(event) =>
              onCardChange({ ...card, description: event.target.value })
            }
          />
        </Label>
      </div>
      <Reveal id={text ? "text" : "no-text"} empty={!text} pull="-mt-4">
        {text && visual.mode === "preset" ? (
          <Label className="grid content-start gap-1.5">
            <span>{copy("text")}</span>
            <textarea
              className="min-h-28 w-full min-w-0 resize-y border border-input bg-transparent px-2.5 py-2 text-sm placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none dark:bg-input/30"
              value={visual.options.text ?? ""}
              onChange={(event) =>
                onCardChange({
                  ...card,
                  visualization: {
                    ...visual,
                    options: { ...visual.options, text: event.target.value },
                  },
                })
              }
            />
          </Label>
        ) : null}
      </Reveal>
    </FormSection>
  );
}

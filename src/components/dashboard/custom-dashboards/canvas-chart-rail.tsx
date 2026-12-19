import {
  P3_PRESETS,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import {
  canvasCategoryLabel,
  canvasChartLabel,
  canvasCopy,
  canvasRoleLabel,
} from "./canvas-editor-copy";
import type { Copy } from "./canvas-editor-fields";
import { type BindableField, missingRoles } from "./canvas-editor-model";
import { CanvasPresetGlyph } from "./canvas-preset-glyph";

const CATEGORIES = [...new Set(P3_PRESETS.map((preset) => preset.category))];

/**
 * Every chart, grouped by kind, in the editor's left column (a scrolling
 * strip above the form on narrower screens). A chart the current data cannot
 * fill stays selectable and says what it needs; recommended charts are
 * marked. Picking one is a radio choice: one chart per card.
 */
export function ChartRail({
  value,
  recommended,
  fields,
  locale,
  copy,
  onChange,
}: {
  readonly value: PresetId | undefined;
  readonly recommended: readonly PresetId[];
  readonly fields: readonly BindableField[];
  readonly locale: Locale;
  readonly copy: Copy;
  readonly onChange: (preset: PresetId) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={copy("chartType")}
      className="flex min-w-0 gap-4 overflow-x-auto pb-1 xl:flex-col xl:gap-3 xl:overflow-visible xl:pb-0"
    >
      {CATEGORIES.map((category) => (
        <section
          key={category}
          aria-label={canvasCategoryLabel(category, locale)}
          className="flex shrink-0 gap-1 xl:flex-col"
        >
          <h3 className="hidden px-2 pb-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground xl:block">
            {canvasCategoryLabel(category, locale)}
          </h3>
          {P3_PRESETS.filter((preset) => preset.category === category).map(
            (preset) => {
              const selected = preset.id === value;
              const lacking =
                fields.length && !selected ? missingRoles(preset, fields) : [];
              const needs = lacking.length
                ? formatI18nTemplate(copy("chartNeeds"), {
                    roles: lacking
                      .map((role) => canvasRoleLabel(role, locale))
                      .join(canvasCopy(locale, "listSeparator")),
                  })
                : undefined;
              const suggested = recommended.includes(preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={needs}
                  onClick={() => onChange(preset.id)}
                  className={cn(
                    "flex shrink-0 items-center gap-2 border px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-1 focus-visible:outline-ring",
                    selected
                      ? "border-primary bg-primary/5 text-foreground"
                      : "border-transparent hover:bg-muted/50",
                    !selected && lacking.length
                      ? "text-muted-foreground"
                      : "text-foreground",
                  )}
                >
                  <CanvasPresetGlyph
                    preset={preset.id}
                    className={cn(
                      "size-4 shrink-0",
                      selected && "text-primary",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {canvasChartLabel(preset.id, locale)}
                  </span>
                  {suggested && !selected ? (
                    <span
                      aria-label={copy("recommended")}
                      title={copy("recommended")}
                      className="size-1.5 shrink-0 bg-primary"
                    />
                  ) : null}
                  {needs ? <span className="sr-only">{needs}</span> : null}
                </button>
              );
            },
          )}
        </section>
      ))}
    </div>
  );
}

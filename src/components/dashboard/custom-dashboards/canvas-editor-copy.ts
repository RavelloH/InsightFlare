import type { DataShape } from "@/lib/custom-dashboards/contract/config";
import type {
  PresetCategory,
  PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

// Canvas editor copy lives in src/i18n/*.yaml under customDashboards.canvas.
// The typed AppMessages keys keep every preset and category covered.
type CanvasMessages = AppMessages["customDashboards"]["canvas"];
export type CanvasCopyKey = keyof CanvasMessages["editor"];

export function canvasCategoryLabel(category: PresetCategory, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.categories[category];
}
export function canvasChartLabel(preset: PresetId, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.charts[preset];
}
export function canvasCopy(locale: Locale, key: CanvasCopyKey) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.editor[key];
}
/** A preset's field role; a role without copy shows its id. */
export function canvasRoleLabel(role: string, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  const roles: Readonly<Record<string, string | undefined>> =
    messages.customDashboards.canvas.roles;
  return roles[role] ?? role;
}
export function canvasShapeLabel(shape: DataShape, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.shapes[shape];
}
export type CanvasChoice = keyof CanvasMessages["choices"];
/** Wording for a style option's value, such as a legend that is shown. */
export function canvasChoiceLabel(choice: CanvasChoice, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  return messages.customDashboards.canvas.choices[choice];
}
/**
 * Wording for a raw option value of a query, such as a metric, a grouping
 * field or a statistic. Grouping by a visit field reads as that field.
 */
export function canvasValueLabel(value: string, locale: Locale) {
  const messages: AppMessages = getRuntimeMessages(locale);
  const values: Readonly<Record<string, string | undefined>> =
    messages.customDashboards.canvas.values;
  const key = value.startsWith("visit.") ? value.slice("visit.".length) : value;
  if (key === "site") return messages.workspace.columns.site;
  return values[key] ?? value;
}
/** A field of an Explore row. A whole session's or visitor's time is a sum
 * over its pages, so it is not named like one page's. */
export function exploreFieldLabel(
  field: {
    readonly kind: string;
    readonly field?: string;
    readonly path?: string;
  },
  locale: Locale,
) {
  if (field.kind === "property") return field.path ?? "";
  const name = field.field ?? "";
  return canvasValueLabel(
    name === "durationMs" && field.kind !== "visit"
      ? `${field.kind}DurationMs`
      : name,
    locale,
  );
}
/**
 * A dataset field as the editor names it. Explore columns carry their ID as
 * their label (such as `visitedAt`), so those read through the value labels.
 */
export function canvasFieldLabel(
  column: { readonly id: string; readonly label: string },
  locale: Locale,
) {
  return column.label && column.label !== column.id
    ? column.label
    : canvasValueLabel(column.id, locale);
}

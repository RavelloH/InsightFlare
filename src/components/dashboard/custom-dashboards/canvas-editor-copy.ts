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

import type { ElementMarker } from "@/tracker/next/config";

import { isElementClickConfig } from "./element-observations";
import type { SystemEventDefinition } from "./registry";
export const ANCHOR_NAVIGATION = "#anchor_navigation",
  UI_INTERACTION = "#ui_interaction";
export type AnchorAction = "navigate" | "back_to_top";
export type UiAction = "open" | "close" | "select" | "expand" | "collapse";
export type UiType =
  "tab" | "accordion" | "dialog" | "dropdown" | "drawer" | "other";
export type UiState = boolean | string;
export interface AnchorConfig {
  markers: ElementMarker[];
  allowApp: boolean;
  maxPerMinute: number;
}
export interface UiConfig {
  components: {
    key: string;
    type: UiType;
    actions: UiAction[];
    options: string[];
    maxPerMinute: number;
  }[];
}
const types = ["tab", "accordion", "dialog", "dropdown", "drawer", "other"];
const actions = ["open", "close", "select", "expand", "collapse"];
const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).every((k) => keys.includes(k));
const own = (v: object, k: string) =>
  Object.prototype.hasOwnProperty.call(v, k);
const key = (v: unknown): v is string =>
  typeof v === "string" &&
  v.trim() === v &&
  /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) &&
  !/^(prototype|constructor)$/i.test(v);
const rate = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 60;
export function validAnchor(v: unknown): v is AnchorConfig {
  return (
    obj(v) &&
    only(v, ["markers", "allowApp", "maxPerMinute"]) &&
    typeof v.allowApp === "boolean" &&
    rate(v.maxPerMinute) &&
    Array.isArray(v.markers) &&
    v.markers.length > 0 &&
    v.markers.every(
      (m) => obj(m) && only(m, ["key", "selector"]) && key(m.key),
    ) &&
    isElementClickConfig({ markers: v.markers })
  );
}
export function validUi(v: unknown): v is UiConfig {
  if (
    !obj(v) ||
    !only(v, ["components"]) ||
    !Array.isArray(v.components) ||
    !v.components.length ||
    v.components.length > 32
  )
    return false;
  const found = new Set<string>();
  for (const c of v.components) {
    if (
      !obj(c) ||
      !only(c, ["key", "type", "options", "actions", "maxPerMinute"]) ||
      !key(c.key) ||
      found.has(c.key) ||
      typeof c.type !== "string" ||
      !types.includes(c.type) ||
      !rate(c.maxPerMinute) ||
      !Array.isArray(c.actions) ||
      !c.actions.length ||
      c.actions.length > 5 ||
      c.actions.some((a) => !actions.includes(a)) ||
      new Set(c.actions).size !== c.actions.length ||
      !Array.isArray(c.options) ||
      c.options.length > 32 ||
      !c.options.every(key) ||
      new Set(c.options).size !== c.options.length ||
      (c.actions.includes("select") && !c.options.length)
    )
      return false;
    found.add(c.key);
  }
  return true;
}
const anchorProps = (p: Record<string, unknown>) =>
  only(p, ["anchorKey", "method", "action"]) &&
  key(p.anchorKey) &&
  ["link", "keyboard", "app"].some((m) => m === p.method) &&
  (!own(p, "action") || p.action === "navigate" || p.action === "back_to_top");
const uiProps = (p: Record<string, unknown>) =>
  only(p, ["componentKey", "componentType", "action", "optionKey", "method"]) &&
  key(p.componentKey) &&
  types.some((t) => t === p.componentType) &&
  actions.some((a) => a === p.action) &&
  (p.method === "app" || p.method === "native") &&
  (!own(p, "optionKey") || key(p.optionKey)) &&
  (p.action !== "select" || key(p.optionKey));
export function permitsAnchorUi(
  name: string,
  p: unknown,
  anchor?: AnchorConfig | false,
  ui?: UiConfig | false,
) {
  if (!obj(p)) return false;
  if (name === ANCHOR_NAVIGATION)
    return (
      !!anchor &&
      anchorProps(p) &&
      anchor.markers.some((m) => m.key === p.anchorKey) &&
      (p.method !== "app" || anchor.allowApp)
    );
  if (name !== UI_INTERACTION || !ui || !uiProps(p) || p.method !== "app")
    return false;
  const c = ui.components.find((c) => c.key === p.componentKey);
  return (
    !!c &&
    c.type === p.componentType &&
    c.actions.some((a) => a === p.action) &&
    (!own(p, "optionKey") || c.options.some((k) => k === p.optionKey))
  );
}
export const anchorUiDefinitions = [
  {
    name: ANCHOR_NAVIGATION,
    browserProducers: ["anchorNavigation"],
    id: -128,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    validate: anchorProps,
  },
  {
    name: UI_INTERACTION,
    browserProducers: ["uiInteraction"],
    id: -129,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    validate: uiProps,
  },
] as const satisfies readonly SystemEventDefinition[];

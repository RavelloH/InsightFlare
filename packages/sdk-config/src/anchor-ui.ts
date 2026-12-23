import type { UiAction, UiType } from "@insightflare/sdk-core/anchor-ui";
import {
  actions,
  ANCHOR_NAVIGATION,
  anchorProps,
  key,
  only,
  own,
  types,
  UI_INTERACTION,
  uiProps,
} from "@insightflare/sdk-core/anchor-ui";

import type { ElementMarker } from "./element-observations";
import { isElementClickConfig } from "./element-observations";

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

const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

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

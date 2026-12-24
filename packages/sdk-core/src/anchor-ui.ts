import type { SystemEventDefinition } from "./registry";

export const UI_INTERACTION = "#ui_interaction";

export type UiAction = "open" | "close" | "select" | "expand" | "collapse";

export type UiType =
  "tab" | "accordion" | "dialog" | "dropdown" | "drawer" | "other";

export type UiState = boolean | string;

export const types = [
  "tab",
  "accordion",
  "dialog",
  "dropdown",
  "drawer",
  "other",
];

export const actions = ["open", "close", "select", "expand", "collapse"];

export const only = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).every((k) => keys.includes(k));

export const own = (v: object, k: string) =>
  Object.prototype.hasOwnProperty.call(v, k);

export const key = (v: unknown): v is string =>
  typeof v === "string" &&
  v.trim() === v &&
  /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) &&
  !/^(prototype|constructor)$/i.test(v);

export const uiProps = (p: Record<string, unknown>) =>
  only(p, ["componentKey", "componentType", "action", "optionKey", "method"]) &&
  key(p.componentKey) &&
  types.some((t) => t === p.componentType) &&
  actions.some((a) => a === p.action) &&
  (p.method === "app" || p.method === "native") &&
  (!own(p, "optionKey") || key(p.optionKey)) &&
  (p.action !== "select" || key(p.optionKey));

export const anchorUiDefinitions = [
  {
    name: UI_INTERACTION,
    browserProducers: ["uiInteraction"],
    id: -129,
    kind: "observation",
    allowedSources: ["browser"],
    schemaVersion: 1,
    fields: {
      componentKey: "identifier",
      componentType: "fact",
      action: "fact",
      optionKey: "identifier",
      method: "fact",
    },
    validate: uiProps,
  },
] as const satisfies readonly SystemEventDefinition[];

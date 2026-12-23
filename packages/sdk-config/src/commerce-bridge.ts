import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";
export const COMMERCE_PATH = "/__insightflare_commerce__";
export const COMMERCE_ACTIONS = [
  "view_item",
  "add_to_cart",
  "remove_from_cart",
  "begin_checkout",
  "purchase_intent",
] as const;
export type CommerceAction = (typeof COMMERCE_ACTIONS)[number];
export interface CommerceConfig {
  targets: Partial<Record<CommerceAction, string>>;
  itemKeys: string[];
  categories: string[];
  maxPerMinute: number;
  quoteCurrency: false | string;
}
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const key = (v: unknown): v is string =>
  typeof v === "string" &&
  v === v.trim() &&
  /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(v) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, v) &&
  v !== "prototype";
const list = (v: unknown) =>
  Array.isArray(v) &&
  v.length <= 32 &&
  v.every(key) &&
  v.length === new Set(v).size;
export function validCommerce(v: unknown): v is CommerceConfig {
  if (
    !obj(v) ||
    Object.keys(v).length !== 5 ||
    !obj(v.targets) ||
    !list(v.itemKeys) ||
    !list(v.categories) ||
    !(v.quoteCurrency === false || isRevenueCurrency(v.quoteCurrency)) ||
    typeof v.maxPerMinute !== "number" ||
    !Number.isSafeInteger(v.maxPerMinute) ||
    v.maxPerMinute < 1 ||
    v.maxPerMinute > 120
  )
    return false;
  const entries = Object.entries(v.targets);
  return (
    entries.length > 0 &&
    entries.every(
      ([a, t]) => COMMERCE_ACTIONS.some((x) => x === a) && key(t),
    ) &&
    new Set(entries.map((e) => e[1])).size === entries.length
  );
}
export function acceptsCommerce(
  cfg: CommerceConfig | false | undefined,
  target: unknown,
  v: unknown,
) {
  if (!cfg || !obj(v)) return false;
  const action = Object.entries(cfg.targets).find((e) => e[1] === target)?.[0];
  if (!action) return false;
  const fields = Object.entries(v);
  if (
    !fields.every(([k, x]) =>
      k === "itemKey"
        ? typeof x === "string" && cfg.itemKeys.includes(x)
        : k === "category"
          ? typeof x === "string" && cfg.categories.includes(x)
          : k === "quantity" || k === "itemCount"
            ? typeof x === "number" &&
              Number.isSafeInteger(x) &&
              x >= 0 &&
              x <= 10000
            : k === "currency"
              ? !!cfg.quoteCurrency && x === cfg.quoteCurrency
              : k === "quotedValueMinor"
                ? !!cfg.quoteCurrency &&
                  typeof x === "number" &&
                  Number.isSafeInteger(x) &&
                  x >= 0
                : false,
    )
  )
    return false;
  if ("currency" in v !== "quotedValueMinor" in v) return false;
  return action === "begin_checkout" || action === "purchase_intent"
    ? !("itemKey" in v || "category" in v)
    : "itemKey" in v || "category" in v;
}

import "./observation";
import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
let seen = new WeakMap<object, Set<string>>(),
  starts: number[] = [];
const permit = () =>
  S.mode_ === "active" &&
  !off("commerce") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  !(navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl;
api.reportCommerce = (action, input) => {
  settle();
  const c = cfg.commerce;
  if (
    !c ||
    !permit() ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !Object.prototype.hasOwnProperty.call(c.targets, action) ||
    seen.get(input)?.has(action)
  )
    return false;
  const target = c.targets[action];
  if (!target) return false;
  const now = performance.now();
  starts = starts.filter((t) => now - t < 60000);
  if (starts.length >= c.maxPerMinute) return false;
  const epoch = S.epoch_,
    properties: Record<string, string | number> = {};
  try {
    const get = (k: string): unknown =>
      Object.getOwnPropertyDescriptor(input, k)?.value;
    const single = action !== "begin_checkout" && action !== "purchase_intent";
    if (single) {
      const item = get("itemKey"),
        category = get("category");
      if (typeof item === "string" && c.itemKeys.includes(item))
        properties.itemKey = item;
      if (typeof category === "string" && c.categories.includes(category))
        properties.category = category;
      if (!Object.keys(properties).length) return false;
    }
    for (const k of ["quantity", "itemCount"]) {
      const n = get(k);
      if (
        typeof n === "number" &&
        Number.isSafeInteger(n) &&
        n >= 0 &&
        n <= 10000
      )
        properties[k] = n;
    }
    if (c.quoteCurrency && get("currency") === c.quoteCurrency) {
      const q = get("quotedValueMinor");
      if (typeof q === "number" && Number.isSafeInteger(q) && q >= 0) {
        properties.currency = c.quoteCurrency;
        properties.quotedValueMinor = q;
      }
    }
  } catch {
    return false;
  }
  if (!live(epoch) || !permit()) return false;
  starts.push(now);
  const accepted = !!capture(
    {
      kind: "event",
      bridge: "commerce",
      name: target,
      identity: { kind: "standalone" },
      properties,
    },
    null,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_commerce__",
      },
      permitted: () => live(epoch) && permit(),
    },
  );
  if (accepted) {
    const a = seen.get(input) ?? new Set<string>();
    a.add(action);
    seen.set(input, a);
  }
  return accepted;
};
S.modes_.push((m) => {
  if (m !== "active") {
    seen = new WeakMap();
    starts = [];
  }
});

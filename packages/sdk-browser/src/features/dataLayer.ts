import { projectFields } from "./mapFields";
import "./observation";
import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
let starts: number[] = [];
let seen = new WeakMap<object, Set<string>>();
const permit = () =>
  S.mode_ === "active" &&
  !off("dataLayer") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  !(navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl;
api.reportDataLayer = (source, input) => {
  settle();
  if (
    !permit() ||
    !cfg.dataLayer ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  )
    return false;
  const rule = cfg.dataLayer.rules.find((r) => r.source === source);
  if (!rule) return false;
  if (seen.get(input)?.has(source)) return false;
  const now = performance.now();
  starts = starts.filter((t) => now - t < 60000);
  if (starts.length >= cfg.dataLayer.maxPerMinute) return false;
  const epoch = S.epoch_;
  const properties = projectFields(input, rule.fields);
  if (!properties) return false;
  if (!live(epoch) || !permit()) return false;
  starts.push(now);
  const accepted = !!capture(
    {
      kind: "event",
      bridge: "dataLayer",
      name: rule.target,
      identity: { kind: "standalone" },
      properties,
    },
    null,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_data_layer__",
      },
      permitted: () => live(epoch) && permit(),
    },
  );
  if (accepted) {
    const names = seen.get(input) ?? new Set<string>();
    names.add(source);
    seen.set(input, names);
  }
  return accepted;
};
S.modes_.push((m) => {
  if (m !== "active") {
    starts = [];
    seen = new WeakMap();
  }
});

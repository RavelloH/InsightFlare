import "./observation";
import { activityPermitted, recordActivity } from "./activityObservation";
import { listen } from "./listen";
import { live, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
const name = "networkConnectivity";
type State = "online" | "offline";
const read = (): State => (navigator.onLine ? "online" : "offline");
let stable: State = read();
let timer: ReturnType<typeof setTimeout> | undefined;
let pending: State | undefined;
let offlineSince: number | undefined;
let view = "",
  count = 0;
const currentView = () => (S.visit_?.id_ ?? "") + "\n" + location.href;
function refreshView() {
  const next = currentView();
  if (view !== next) {
    view = next;
    count = 0;
    offlineSince = undefined;
  }
}
function hints() {
  const c = (
    navigator as Navigator & {
      connection?: { effectiveType?: string; saveData?: boolean };
    }
  ).connection;
  const type = c?.effectiveType;
  return {
    ...(type && ["slow-2g", "2g", "3g", "4g"].includes(type)
      ? { effectiveType: type.replace("-", "_") }
      : {}),
    ...(typeof c?.saveData === "boolean" ? { saveData: c.saveData } : {}),
  };
}
function onChange(event: Event) {
  if (!event.isTrusted || !activityPermitted(name)) return;
  const next = read();
  if (next === pending) return;
  clearTimeout(timer);
  pending = undefined;
  if (next === stable) return;
  pending = next;
  const transitionView = currentView(),
    epoch = S.epoch_,
    at = performance.now();
  timer = setTimeout(() => {
    pending = undefined;
    settle();
    if (
      !live(epoch) ||
      !activityPermitted(name) ||
      read() !== next ||
      stable === next
    )
      return;
    refreshView();
    const previous = stable;
    stable = next;
    if (view !== transitionView) {
      offlineSince = undefined;
      return;
    }
    if (next === "offline") offlineSince = at;
    const duration =
      next === "online" && offlineSince !== undefined
        ? Math.round(at - offlineSince)
        : undefined;
    if (next === "online") offlineSince = undefined;
    if (count >= 20 || (next === "offline" && !cfg.queue)) return;
    count++;
    recordActivity(name, "#network_change", {
      state: next,
      previous,
      ...(duration !== undefined && duration >= 0 && duration <= 86400000
        ? { offlineDurationMs: duration }
        : {}),
      ...(cfg.networkConnectivity!.coarseHints ? hints() : {}),
    });
  }, cfg.networkConnectivity!.debounceMs);
}
listen("online", name, onChange);
listen("offline", name, onChange);
S.modes_.push(() => {
  clearTimeout(timer);
  pending = undefined;
  stable = read();
  offlineSince = undefined;
});

import "./observation";
import { api, capture, live, S, settle } from "../kernel";
import { elementAllowed } from "./elementMarkers";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { UiState } from "@insightflare/sdk-core/anchor-ui";
declare const cfg: RuntimeConfig;
const feature = "uiInteraction";
const activeTransitions = new Map<string, object>();
let view = "",
  visit = S.visit_,
  history = new Map<string, { state: UiState; times: number[] }>();
api.beginUiInteraction = (key, previous) => {
  settle();
  const config = cfg.uiInteraction;
  if (!config || !elementAllowed(feature)) return;
  const component = config.components.find((x) => x.key === key);
  if (
    !component ||
    (typeof previous !== "boolean" && !component.options.includes(previous))
  )
    return;
  const href = location.href,
    epoch = S.epoch_,
    visitAtStart = S.visit_;
  if (href !== view || visit !== S.visit_) {
    view = href;
    visit = S.visit_;
    history.clear();
    activeTransitions.clear();
  }
  const generation = {};
  activeTransitions.set(key, generation);
  let used = false;
  return (action, next, option) => {
    if (used) return false;
    used = true;
    settle();
    const deliveryPermitted = () => live(epoch) && elementAllowed(feature);
    const capturePermitted = () =>
      deliveryPermitted() &&
      location.href === href &&
      S.visit_ === visitAtStart;
    const last = history.get(key);
    if (
      !capturePermitted() ||
      activeTransitions.get(key) !== generation ||
      !component.actions.includes(action) ||
      next === previous ||
      last?.state === next
    )
      return false;
    const select = action === "select";
    if (
      select
        ? typeof next !== "string" ||
          !component.options.includes(next) ||
          (option !== undefined && option !== next)
        : typeof previous !== "boolean" ||
          next !== (action === "open" || action === "expand") ||
          (option !== undefined && !component.options.includes(option))
    )
      return false;
    const now = performance.now(),
      times = (last?.times ?? []).filter((x) => now - x < 60000);
    if (times.length >= component.maxPerMinute) return false;
    history.set(key, { state: next, times: [...times, now] });
    const optionKey = select ? String(next) : option;
    return !!capture(
      {
        kind: "event",
        name: "#ui_interaction",
        identity: { kind: "standalone" },
        properties: {
          componentKey: key,
          componentType: component.type,
          action,
          ...(optionKey ? { optionKey } : {}),
          method: "app",
        },
      },
      null,
      Date.now(),
      {
        context: {
          hostname: location.hostname,
          pathname: "/__insightflare_path_withheld__",
        },
        permitted: capturePermitted,
        deliveryPermitted_: deliveryPermitted,
      },
    );
  };
};
S.modes_.push((m) => {
  if (m !== "active") {
    view = "";
    visit = null;
    history.clear();
    activeTransitions.clear();
  }
});

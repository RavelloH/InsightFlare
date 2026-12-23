import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { S, settle } from "../kernel";
import {
  elementAllowed,
  emitElement,
  excluded,
  marker,
} from "./elementMarkers";
import { listen } from "./listen";
import "./observation";
declare const cfg: RuntimeConfig;
let view = "";
let count = 0;
listen("click", "elementClick", (event) => {
  settle();
  if (
    !event.isTrusted ||
    !elementAllowed("elementClick") ||
    !cfg.elementClick ||
    !(event.target instanceof Element)
  )
    return;
  if (
    event
      .composedPath()
      .some((node) => node instanceof Element && excluded(node))
  )
    return;
  const key = (S.visit_?.id_ ?? "") + location.href;
  if (key !== view) {
    count = 0;
    view = key;
  }
  if (count >= 20) return;
  for (let el: Element | null = event.target; el; el = el.parentElement) {
    const rule = marker(
      el,
      "data-insightflare-click",
      cfg.elementClick.markers,
    );
    if (!rule) continue;
    const elementType = el.matches("button,[role=button]")
      ? "button"
      : el.matches("a[href],[role=link]")
        ? "link"
        : "other";
    if (
      emitElement(
        "elementClick",
        "#element_click",
        {
          elementKey: rule.key,
          ...(rule.group ? { group: rule.group } : {}),
          elementType,
          method: (event as MouseEvent).detail === 0 ? "keyboard" : "pointer",
        },
        S.epoch_,
      )
    )
      count++;
    break;
  }
});
S.modes_.push((mode) => {
  if (mode !== "active") {
    view = "";
    count = 0;
  }
});

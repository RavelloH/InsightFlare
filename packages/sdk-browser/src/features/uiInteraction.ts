// Parts of a page that visitors open, close or switch between. Browsers and
// accessible components show their state in the same attributes, so only a
// change that follows something the visitor did has to be told apart.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { UiAction, UiType } from "@insightflare/sdk-core/page-events";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { allowed, api, S, settle } from "../kernel";
import { isPrivate, visited } from "./elementsCore";
import { nameOf } from "./elementsName";
import { textOf } from "./elementsText";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "uiInteraction";
const HEADING = "h1,h2,h3,h4,h5,h6,dt,[role=heading]";
const REACTION_MS = 1000;
/** When the visitor last did something that has not led to a record. */
let acted: number | undefined;
let changes: MutationObserver | undefined;

type Change = [
  type: UiType,
  action: UiAction,
  /** Holds the text visitors know it by. */
  label?: Element | null,
];

function changed(element: Element, attribute: string, on: boolean) {
  const is = (selector: string) => element.matches(selector);
  const opened = on ? "open" : "close";
  const expanded = on ? "expand" : "collapse";
  let change: Change | undefined;
  if (attribute == "open") {
    if (is("details"))
      change = ["accordion", expanded, element.querySelector("summary")];
    else if (is("dialog")) {
      const label = element.getAttribute("aria-labelledby");
      change = [
        "dialog",
        opened,
        element.hasAttribute("aria-label")
          ? element
          : (label && document.getElementById(label)) ||
            element.querySelector(HEADING),
      ];
    }
  } else if (attribute == "aria-selected") {
    if (on && is("[role=tab]")) change = ["tab", "select", element];
  }
  // Boxes with suggestions open while somebody types.
  else if (!is("input,textarea")) {
    const popup = element.getAttribute("aria-haspopup");
    change =
      popup == "dialog"
        ? ["dialog", opened, element]
        : (popup && popup != "false") || is("[role=combobox]")
          ? ["dropdown", opened, element]
          : [
              element.closest(HEADING) ? "accordion" : "other",
              expanded,
              element,
            ];
  }
  return change;
}

const isOn = (attribute: string, value: string | null) =>
  attribute == "open" ? value != null : value == "true";

function observe(mutations: MutationRecord[]) {
  settle();
  if (acted == null || performance.now() - acted > REACTION_MS) return;
  const seen = new Set<Node>();
  let found: [element: Element, change: Change] | undefined;
  for (const { target, attributeName, oldValue } of mutations) {
    const element = target as Element;
    const attribute = attributeName!;
    const on = isOn(attribute, element.getAttribute(attribute));
    // The first of several changes knows the state before.
    if (seen.has(element)) continue;
    seen.add(element);
    if (on == isOn(attribute, oldValue) || isPrivate(element)) continue;
    const change = changed(element, attribute, on);
    if (!change) continue;
    // Opening one part often closes another by itself.
    if (!found || on) found = [element, change];
    if (on) break;
  }
  if (!found) return;
  acted = undefined;
  const [element, [type, action, label]] = found;
  record(FEATURE, "#ui_interaction", {
    name: nameOf(element),
    type,
    action,
    text: label && cfg.uiInteraction!.recordText ? textOf(label) : undefined,
  });
}

for (const type of ["click", "keydown"])
  listen(type, FEATURE, (event) => {
    if (visited(event)) acted = performance.now();
  });

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  // The next page starts in a state of its own.
  acted = undefined;
};
const nextSkip = S.onSkip_;
S.onSkip_ = () => {
  nextSkip?.();
  acted = undefined;
};
S.modes_.push(() => {
  acted = undefined;
  if (changes || !allowed()) return;
  changes = new MutationObserver(observe);
  changes.observe(document, {
    subtree: true,
    attributeOldValue: true,
    attributeFilter: ["open", "aria-expanded", "aria-selected"],
  });
});

api.beginUiInteraction = (value, type = "other") => {
  settle();
  const name = typeof value == "string" && cleanIdentifier(value);
  if (
    !name ||
    !allowed() ||
    !["accordion", "tab", "dialog", "dropdown", "other"].includes(type)
  )
    return;
  const epoch = S.epoch_;
  const visit = S.visit_ ?? null;
  let done = false;
  return (action) => {
    settle();
    if (
      done ||
      epoch != S.epoch_ ||
      !["open", "close", "expand", "collapse", "select"].includes(action)
    )
      return false;
    acted = undefined;
    return (done = record(
      FEATURE,
      "#ui_interaction",
      { name, type, action },
      visit,
    ));
  };
};

// How visitors get along with each field of a form, never what is in it.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy";
import { isSensitiveField } from "@insightflare/sdk-core/sensitive-fields";
import { S, settle, type Visit } from "../kernel";
import { nameOf, visited } from "./elements";
import { formOf, identify, since, type FormIdentity } from "./forms";
import { onLeave } from "./leave";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "formField";

interface FieldUse {
  type_: string;
  form_: FormIdentity;
  visit_: Visit | null;
  first_: number;
  hesitation_?: number;
  focusMs_: number;
  refocused_: number;
  changed_?: boolean;
}
const filled = new Map<HTMLFormElement, Map<string, FieldUse>>();
/** The field that has the focus, and since when. */
let active: FieldUse | undefined;
let start = 0;
/** The field that had it last, also while the visitor is in another window. */
let last: FieldUse | undefined;
/** Had the focus when the page was hidden. */
let paused: FieldUse | undefined;
/** Fields that were a password at some point, whatever they show now. */
const passwords = new WeakSet<Element>();
/** Tracked fields cached after passing privacy checks; cleared on submit/reset. */
let seen = new WeakMap<Element, [HTMLFormElement, FieldUse, string]>();
const fieldKey = (field: HTMLInputElement) =>
  `${field.type}\0${field.getAttribute("data-insightflare-name") ?? ""}\0${field.getAttribute("id") ?? ""}\0${field.getAttribute("name") ?? ""}`;
/** Observers tracking dynamically inserted or toggled password inputs per form. */
const observers = new Map<HTMLFormElement, MutationObserver>();

function markPasswords(root: Element) {
  if (root.matches('[type="password"]')) passwords.add(root);
  root
    .querySelectorAll('[type="password"]')
    .forEach((item) => passwords.add(item));
}

function handleMutations(records: MutationRecord[]) {
  for (const { type, target, addedNodes, oldValue } of records) {
    if (type == "childList") {
      addedNodes.forEach((node) => {
        if (node.nodeType == 1) markPasswords(node as Element);
      });
    } else if (
      target.nodeType == 1 &&
      (oldValue?.toLowerCase() == "password" ||
        (target as HTMLInputElement).type == "password")
    ) {
      passwords.add(target as Element);
    }
  }
}

function watchForm(form: HTMLFormElement) {
  let observer = observers.get(form);
  if (observer) {
    handleMutations(observer.takeRecords());
    return;
  }
  markPasswords(form);
  observer = new MutationObserver(handleMutations);
  observer.observe(form, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["type"],
    attributeOldValue: true,
  });
  observers.set(form, observer);
}

function unwatchForm(form: HTMLFormElement) {
  const observer = observers.get(form);
  if (!observer) return;
  handleMutations(observer.takeRecords());
  observer.disconnect();
  observers.delete(form);
}

function clearObservers() {
  observers.forEach((observer) => {
    handleMutations(observer.takeRecords());
    observer.disconnect();
  });
  observers.clear();
}

const TYPES =
  "text textarea select checkbox radio number range url color file".split(" ");
const DATES = ["date", "time", "month", "week", "datetime-local"];

function typeOf(field: HTMLInputElement) {
  const tag = field.tagName.toLowerCase();
  const type = tag == "input" ? field.type : tag;
  return DATES.includes(type)
    ? "date"
    : TYPES.includes(type)
      ? type
      : undefined;
}

/** Labels are only read to recognize a field that must be left alone. */
const describes = (field: HTMLInputElement) =>
  [
    ...[
      "data-insightflare-name",
      "name",
      "id",
      "autocomplete",
      "placeholder",
      "aria-label",
    ].map((attribute) => field.getAttribute(attribute)),
    field.labels?.[0]?.textContent,
  ]
    .map((text) => (text ?? "").slice(0, 200))
    .join(" ");

function stop() {
  if (active) active.focusMs_ += since(start)!;
  active = undefined;
}

function begin(use?: FieldUse) {
  stop();
  active = use;
  start = performance.now();
}

function touched(event: Event): FieldUse | undefined {
  if (!visited(event)) return;
  settle();
  const field = event.target as HTMLInputElement;
  if (passwords.has(field)) return;
  const form = field.matches("input,select,textarea") && formOf(field);
  if (!form) return;
  watchForm(form);
  if (field.type == "password") {
    passwords.add(field);
    return;
  }
  const type = typeOf(field);
  if (!type || passwords.has(field) || isSensitiveField(describes(field)))
    return;
  // The options of one question share a name.
  const name =
    (/^(?:radio|checkbox)$/.test(type) &&
      !field.hasAttribute("data-insightflare-name") &&
      cleanIdentifier(field.getAttribute("name") ?? "")) ||
    nameOf(field);
  if (!name || cfg.formField!.excludeFields.includes(name)) return;
  let fields = filled.get(form);
  if (!fields) filled.set(form, (fields = new Map()));
  let use = fields.get(name);
  if (!use) {
    use = {
      type_: type,
      form_: identify(form),
      visit_: S.visit_ ?? null,
      first_: performance.now(),
      focusMs_: 0,
      refocused_: 0,
    };
    fields.set(name, use);
    // It already had the focus.
    if (event.type != "focusin") begin(use);
  }
  seen.set(field, [form, use, fieldKey(field)]);
  return use;
}

listen("focusin", FEATURE, (event) => {
  const use = touched(event);
  if (use && use != last && use.focusMs_) use.refocused_++;
  last = use;
  begin(use);
});
listen("focusout", FEATURE, stop);
listen("visibilitychange", FEATURE, () => {
  if (document.hidden) {
    paused = active;
    stop();
  } else if (paused) begin(paused);
});

for (const type of ["input", "change"])
  listen(type, FEATURE, (event) => {
    if (!event.isTrusted) return;
    const field = event.target as HTMLInputElement;
    if (passwords.has(field)) return;
    const entry = seen.get(field);
    if (
      entry &&
      entry[1].changed_ &&
      entry[0] === field.form &&
      entry[2] === fieldKey(field)
    ) {
      settle();
      if (seen.get(field) === entry && entry[1].visit_ === (S.visit_ ?? null))
        return;
    }
    const use = touched(event);
    if (!use || use.changed_) return;
    use.changed_ = true;
    use.hesitation_ = since(use.first_);
  });

function finish(form: HTMLFormElement) {
  stop();
  paused = undefined;
  seen = new WeakMap();
  unwatchForm(form);
  const fields = filled.get(form);
  filled.delete(form);
  fields?.forEach((use, field) =>
    record(
      FEATURE,
      "#form_field",
      {
        ...use.form_,
        field,
        type: use.type_,
        changed: !!use.changed_,
        focusMs: Math.min(86400000, use.focusMs_),
        hesitationMs: use.hesitation_,
        refocusCount: Math.min(1000, use.refocused_),
      },
      use.visit_,
    ),
  );
}

listen("submit", FEATURE, (event) => {
  if (event.isTrusted) finish(event.target as HTMLFormElement);
});
onLeave(() => {
  [...filled.keys()].forEach(finish);
  clearObservers();
});
S.modes_.push((mode) => {
  if (mode == "active") return;
  filled.clear();
  seen = new WeakMap();
  clearObservers();
  active = last = paused = undefined;
});

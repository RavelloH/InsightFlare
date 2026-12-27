// How visitors get along with each field of a form, never what is in it.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { isSensitiveField } from "@insightflare/sdk-core/sensitive-fields";
import { S, settle, type Visit } from "../kernel";
import { visited } from "./elementsCore";
import { nameOf } from "./elementsName";
import {
  fieldKey,
  formOf,
  formWatcher,
  identify,
  now,
  onInput,
  since,
  type FormIdentity,
} from "./forms";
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
const addPassword = (element: Element) => passwords.add(element);
const PW = "password";
/** Tracked changed fields cached after passing privacy checks; cleared on submit/reset. */
let seen = new WeakMap<Element, [HTMLFormElement, string, Visit | null]>();

function markPasswords(root: Element) {
  if ((root as HTMLInputElement).type == PW) addPassword(root);
  root.querySelectorAll(`[type=${PW}]`).forEach(addPassword);
}

const watchForm = formWatcher(
  (records) => {
    for (const { target, addedNodes, oldValue } of records)
      if (addedNodes.length)
        addedNodes.forEach(
          (node) => node.nodeType == 1 && markPasswords(node as Element),
        );
      else if (
        oldValue?.toLowerCase() == PW ||
        (target as HTMLInputElement).type == PW
      )
        addPassword(target as Element);
  },
  ["type"],
  true,
);

const TYPES =
  "text textarea select checkbox radio number range url color file".split(" ");
const DATES = "date time month week datetime-local".split(" ");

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
    ..."data-insightflare-name name id autocomplete placeholder aria-label"
      .split(" ")
      .map((attribute) => field.getAttribute(attribute)),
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
  start = now();
}

function touched(event: Event): FieldUse | undefined {
  if (!visited(event)) return;
  settle();
  const field = event.target as HTMLInputElement;
  if (passwords.has(field)) return;
  const form = field.matches("input,select,textarea") && formOf(field);
  if (!form) return;
  if (!watchForm(form)) markPasswords(form);
  if (field.type == PW) {
    addPassword(field);
    return;
  }
  const type = typeOf(field);
  if (!type || passwords.has(field) || isSensitiveField(describes(field)))
    return;
  // The options of one question share a name.
  const name =
    (/^(?:radio|checkbox)$/.test(type) &&
      !("insightflareName" in field.dataset) &&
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
      first_: now(),
      focusMs_: 0,
      refocused_: 0,
    };
    fields.set(name, use);
    // It already had the focus.
    if (event.type != "focusin") begin(use);
  }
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

onInput(FEATURE, (event, field) => {
  if (passwords.has(field)) return;
  const form = field.form;
  const key = form && fieldKey(field);
  const entry = seen.get(field);
  if (form && entry?.[0] == form && entry[1] == key) {
    settle();
    if (seen.get(field) == entry && entry[2] == S.visit_) return;
  }
  const use = touched(event);
  if (!use) return;
  if (!use.changed_) {
    use.changed_ = true;
    use.hesitation_ = since(use.first_);
  }
  if (form) seen.set(field, [form, key as string, use.visit_]);
});

function finish(form: HTMLFormElement) {
  stop();
  paused = undefined;
  seen = new WeakMap();
  watchForm(form, 1);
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
  watchForm();
});
S.modes_.push((mode) => {
  if (mode == "active") return;
  filled.clear();
  seen = new WeakMap();
  watchForm();
  active = last = paused = undefined;
});

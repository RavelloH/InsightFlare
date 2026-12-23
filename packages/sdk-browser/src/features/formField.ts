import { S } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { bindInteraction } from "./formCopyBinding";
import { listen } from "./listen";
import "./observation";
declare const cfg: RuntimeConfig;
type Binding = NonNullable<ReturnType<typeof bindInteraction>>;
type Entry = {
  el_: Element;
  form_: Element;
  b_: Binding;
  n_: number;
  changed_: boolean;
  ms_: number;
  focus_?: number;
};
const entries = new Set<Entry>();
let completed = new WeakMap<Element, Set<string>>();
function forget() {
  entries.clear();
  completed = new WeakMap();
}
S.modes_.push(forget);
const sensitive =
  /passw|credit|card|cc-|payment|e-?mail|tel(ephone)?|phone|ssn|social.security|identity|passport|one-time|otp|address|postal|birth|username|personal.?id|tax.?id|national.?id/i;
function fieldType(el: Element) {
  const tag = el.tagName;
  if (
    sensitive.test(
      ["name", "id", "autocomplete", "inputmode"]
        .map((k) => el.getAttribute(k) || "")
        .join(" "),
    )
  )
    return;
  if (tag === "SELECT") return "select";
  if (tag === "TEXTAREA") return "textarea";
  if (tag !== "INPUT") return;
  const t = (el as HTMLInputElement).type;
  return ["text", "checkbox", "radio"].includes(t)
    ? t
    : t === "range" || t === "number"
      ? "other"
      : undefined;
}
function eligible(e: Entry) {
  return (
    e.b_.permit_() &&
    e.form_ === e.el_.closest("form") &&
    e.form_.getAttribute("data-insightflare-form") === e.b_.rule_.formKey &&
    !e.el_.closest("[data-insightflare-sensitive]") &&
    fieldType(e.el_) === e.b_.rule_.type
  );
}
function pause(e: Entry) {
  if (e.focus_ !== undefined) {
    e.ms_ = Math.min(
      86400000,
      e.ms_ + Math.max(0, Math.round(performance.now() - e.focus_)),
    );
    e.focus_ = undefined;
  }
}
function flush(form?: EventTarget | null) {
  for (const e of entries) {
    const key = e.b_.rule_.key;
    if (form && e.form_ !== form) continue;
    entries.delete(e);
    if (!eligible(e)) continue;
    pause(e);
    let seen = completed.get(e.form_);
    if (!seen) completed.set(e.form_, (seen = new Set()));
    if (seen.has(key)) continue;
    seen.add(key);
    const valid =
      e.b_.rule_.valid && e.el_.getAttribute("data-insightflare-valid");
    e.b_.emit_("#form_field", {
      formKey: e.b_.rule_.formKey,
      fieldKey: key,
      fieldType: e.b_.rule_.type,
      interactionCount: e.n_,
      changed: e.changed_,
      focusDurationMs: e.ms_,
      ...(valid === "true" || valid === "false"
        ? { valid: valid === "true" }
        : {}),
    });
  }
}
for (const name of ["focusin", "input", "change", "focusout"]) {
  listen(name, "formField", (ev) => {
    if (!ev.isTrusted || document.hidden) return;
    const b = bindInteraction(
      "formField",
      ev.target,
      cfg.formField,
      "data-insightflare-field",
      "",
      "[data-insightflare-sensitive]",
    );
    if (
      !b ||
      b.el_ !== ev.target ||
      !fieldType(b.el_) ||
      fieldType(b.el_) !== b.rule_.type
    )
      return;
    const form = b.el_.closest("form"),
      key = b.rule_.key;
    if (
      !form ||
      form.getAttribute("data-insightflare-form") !== b.rule_.formKey
    )
      return;
    if (completed.get(form)?.has(key)) {
      if (name !== "input" && name !== "change") return;
      completed.delete(form); // A new edit after submission starts another cycle.
    }
    // Both dimensions are bounded; concurrent forms using the same public field key
    // retain independent totals. Drop additional active instances rather than evicting them.
    let e: Entry | undefined;
    for (const x of entries) {
      if (!x.b_.sameView_() || !x.form_.isConnected) {
        entries.delete(x);
        continue;
      }
      if (x.form_ === form && x.b_.rule_.key === key) e = x;
    }
    if (!e) {
      if (name === "focusout" || entries.size >= 20) return;
      e = { b_: b, el_: b.el_, form_: form, n_: 0, changed_: false, ms_: 0 };
      entries.add(e);
    }
    if (e.el_ !== b.el_) {
      pause(e);
      e.el_ = b.el_;
      e.b_ = b;
    }
    if (name === "focusout") {
      pause(e);
      return;
    }
    e.n_ = Math.min(1000, e.n_ + 1);
    if (name === "focusin") e.focus_ ??= performance.now();
    else e.changed_ = true;
  });
}
listen("visibilitychange", "formField", () => {
  for (const e of entries.values()) {
    if (document.hidden) pause(e);
    else if (document.activeElement === e.el_) e.focus_ ??= performance.now();
  }
});
listen("submit", "formField", (ev) => {
  if (ev.isTrusted) flush(ev.target);
});
listen("reset", "formField", (ev) => {
  if (!ev.isTrusted) return;
  flush(ev.target);
  if (ev.target instanceof window.Element) completed.delete(ev.target);
});
listen("pagehide", "formField", () => {
  flush();
  forget();
});

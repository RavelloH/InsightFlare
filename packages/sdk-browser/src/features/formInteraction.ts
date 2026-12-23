import { api, S } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { bindInteraction } from "./formCopyBinding";
import { listen } from "./listen";
import "./observation";
import type { FormAttemptResult } from "../client";
declare const cfg: RuntimeConfig;

const formConfig = cfg.formInteraction;
const bindForm = (target: EventTarget | null) =>
  bindInteraction(
    "formInteraction",
    target,
    formConfig,
    "data-insightflare-form",
    "form",
    "",
  );
type Binding = NonNullable<ReturnType<typeof bindInteraction>>;
type State = {
  started_?: number;
  sameView_: () => boolean;
  key_: string;
  result_?: FormAttemptResult;
};
let forms = new WeakMap<NamedNodeMap, State>();
let attempts = new WeakMap<Event, FormAttemptResult>();
function forgetForms() {
  forms = new WeakMap();
  attempts = new WeakMap();
}
S.modes_.push(forgetForms);
function state(b: Binding) {
  let f = forms.get(b.el_.attributes);
  if (!f || !f.sameView_() || f.key_ !== b.rule_.key) {
    f = { sameView_: b.sameView_, key_: b.rule_.key };
    forms.set(b.el_.attributes, f);
  }
  return f;
}
for (const trigger of formConfig?.startOn ?? ["input", "change"]) {
  listen(trigger, "formInteraction", (event) => {
    if (!event.isTrusted) return;
    const b = bindForm(event.target);
    if (!b) return;
    const f = state(b);
    if (
      f.started_ === undefined &&
      b.emit_("#form_start", {
        formKey: b.rule_.key,
        formType: b.rule_.type,
        trigger,
      })
    )
      f.started_ = performance.now();
  });
}
function attempt(target: EventTarget | null, method: "native" | "app") {
  const b = bindForm(target);
  if (!b) return;
  const f = state(b);
  const props = { formKey: b.rule_.key, formType: b.rule_.type };
  const duration = () => {
    const n =
      f.started_ === undefined
        ? undefined
        : Math.round(Math.max(0, performance.now() - f.started_));
    return n !== undefined && n <= 86400000 ? n : undefined;
  };
  if (
    !b.emit_("#form_submit", {
      ...props,
      outcome: "attempt",
      method,
      durationMs: duration(),
    })
  )
    return;
  const complete: FormAttemptResult = (outcome, reason) => {
    if (
      f.result_ !== complete ||
      !b.permit_() ||
      (outcome !== "success" && outcome !== "failure") ||
      (reason !== undefined &&
        (outcome !== "failure" ||
          !["validation", "network", "server", "unknown"].includes(reason)))
    )
      return false;
    if (
      !b.emit_("#form_submit", {
        ...props,
        outcome,
        method: "app",
        durationMs: duration(),
        reason,
      })
    )
      return false;
    f.result_ = undefined;
    forms.delete(b.el_.attributes);
    return true;
  };
  f.result_ = complete;
  return complete;
}
listen("submit", "formInteraction", (event) => {
  if (!event.isTrusted) return;
  const complete = attempt(event.target, "native");
  if (complete) attempts.set(event, complete);
});
// For a native submit handler pass its Event; this never generates a second attempt.
// App-only flows call once per attempt and hold this single-use, generation-bound callback.
api.beginFormAttempt = (form, nativeEvent) =>
  nativeEvent
    ? nativeEvent.target === form
      ? attempts.get(nativeEvent)
      : undefined
    : attempt(form, "app");

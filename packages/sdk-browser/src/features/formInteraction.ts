import type { FormAttemptResult } from "../client";
import { api, S, settle, type Visit } from "../kernel";
import { isPrivate, nameOf, visited } from "./elements";
import { formOf, identify, since, type FormIdentity } from "./forms";
import { onLeave } from "./leave";
import { listen } from "./listen";
import { record } from "./record";

const FEATURE = "formInteraction";

/** One visitor filling in one form, up to sending it. */
interface Use {
  form_: FormIdentity;
  visit_: Visit | null;
  focused_?: number;
  started_?: number;
  sent_?: boolean;
  /** Sent by the browser, and the page has not asked to report the result. */
  open_?: boolean;
  last_?: string;
}
const forms = new Map<HTMLFormElement, Use>();
let lastTarget: EventTarget | null | undefined;
let lastForm: HTMLFormElement | undefined;
let lastKey: string | undefined;
let lastUse: Use | undefined;
const fieldKey = (el: Element) =>
  `${el.getAttribute("data-insightflare-name") ?? ""}\0${el.getAttribute("id") ?? ""}\0${el.getAttribute("name") ?? ""}`;

function useOf(element: Element) {
  const form = formOf(element);
  if (!form) return;
  let use = forms.get(form);
  if (!use)
    forms.set(
      form,
      (use = { form_: identify(form), visit_: S.visit_ ?? null }),
    );
  return use;
}

const send = (
  use: Use,
  outcome: string,
  more?: Record<string, string | undefined>,
) =>
  record(
    FEATURE,
    "#form_submit",
    { ...use.form_, outcome, durationMs: since(use.started_), ...more },
    use.visit_,
  );

function attempt(use: Use) {
  use.sent_ = true;
  use.focused_ = undefined;
  return send(use, "attempt");
}

/** The use of the form this event is about, if it is the visitor's own. */
function touched(event: Event) {
  if (!visited(event)) return;
  settle();
  return useOf(event.target as Element);
}

listen("focusin", FEATURE, (event) => {
  const use = touched(event);
  if (use) use.focused_ ??= performance.now();
});

for (const type of ["input", "change"])
  listen(type, FEATURE, (event) => {
    if (!event.isTrusted) return;
    const target = event.target as HTMLInputElement;
    const form = target.form;
    const key = form ? fieldKey(target) : undefined;
    if (
      form &&
      target === lastTarget &&
      form === lastForm &&
      key === lastKey &&
      lastUse?.started_ != null &&
      !lastUse.sent_
    ) {
      settle();
      if (
        target === lastTarget &&
        form === lastForm &&
        lastUse?.started_ != null &&
        !lastUse.sent_ &&
        lastUse.visit_ === (S.visit_ ?? null)
      )
        return;
    }
    const existing = form && forms.get(form);
    if (existing && existing.started_ != null && !existing.sent_) {
      if (!visited(event)) return;
      settle();
      if (
        forms.get(form) === existing &&
        existing.started_ != null &&
        !existing.sent_ &&
        existing.visit_ === (S.visit_ ?? null)
      ) {
        if (!form.contains(target) && isPrivate(form)) return;
        existing.last_ = nameOf(target) ?? existing.last_;
        lastTarget = target;
        lastForm = form;
        lastKey = key;
        lastUse = existing;
        return;
      }
    }
    const use = touched(event);
    if (!use) return;
    // Changing it again after it was sent is another try.
    if (use.started_ == null || use.sent_) {
      use.sent_ = use.open_ = false;
      record(
        FEATURE,
        "#form_start",
        { ...use.form_, hesitationMs: since(use.focused_) },
        use.visit_,
      );
      use.started_ = performance.now();
    }
    use.last_ = nameOf(target) ?? use.last_;
    lastTarget = target;
    lastForm = form || undefined;
    lastKey = key;
    lastUse = use;
  });

listen("submit", FEATURE, (event) => {
  const use = touched(event);
  if (use) use.open_ = attempt(use);
});

// Pages can check a form at any time. Only a check that follows a button is
// somebody trying to send it, and then every wrong field reports itself.
let pressed: boolean | undefined;
listen("click", FEATURE, (event) => {
  if (
    visited(event)?.some((element) =>
      element.matches("button,[type=submit],[type=image],[role=button]"),
    )
  ) {
    pressed = true;
    setTimeout(() => (pressed = false));
  }
});
listen("invalid", FEATURE, (event) => {
  const use = pressed && touched(event);
  if (!use) return;
  pressed = false;
  send(use, "invalid");
});

onLeave(() => {
  const left = [...forms.values()];
  forms.clear();
  lastTarget = lastForm = lastKey = lastUse = undefined;
  for (const use of left)
    if (use.started_ != null && !use.sent_)
      send(use, "abandon", { lastField: use.last_ });
});
S.modes_.push((mode) => {
  if (mode != "active") {
    forms.clear();
    lastTarget = lastForm = lastKey = lastUse = undefined;
  }
});

api.beginFormAttempt = (form) => {
  settle();
  const use = form instanceof window.Element ? useOf(form) : undefined;
  // The browser's own submission of this form is already recorded.
  if (!use || !(use.open_ || attempt(use))) return;
  use.open_ = false;
  const epoch = S.epoch_;
  let done = false;
  const finish: FormAttemptResult = (outcome, reason) => {
    settle();
    if (
      done ||
      epoch != S.epoch_ ||
      (outcome != "success" && outcome != "failure")
    )
      return false;
    done = true;
    return send(use, outcome, {
      reason:
        outcome == "failure" &&
        ["validation", "network", "server", "unknown"].includes(reason!)
          ? reason
          : undefined,
    });
  };
  return finish;
};

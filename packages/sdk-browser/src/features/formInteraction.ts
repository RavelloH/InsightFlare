import type { FormAttemptResult } from "../client";
import { api, S, settle, type Visit } from "../kernel";
import { isPrivate, visited } from "./elementsCore";
import { nameOf } from "./elementsName";
import {
  fieldKey,
  formOf,
  formWatcher,
  identify,
  now,
  onInput,
  SEARCH,
  since,
  type FormIdentity,
} from "./forms";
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
const watchForm = formWatcher((records) => records.length, ["role", "type"]);
let last: [EventTarget, HTMLFormElement | null, string | null, Use] | undefined;
const isOpen = (use?: Use | null) => use?.started_ != null && !use.sent_;
const reset = () => {
  forms.clear();
  watchForm();
  last = undefined;
};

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
  use.focused_ = last = undefined;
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
  if (use) use.focused_ ??= now();
});

onInput(FEATURE, (event, target) => {
  const form = target.form;
  const key = form && fieldKey(target);
  const cur = last;
  if (form && cur?.[0] == target && form == cur[1] && key == cur[2]) {
    settle();
    if (last == cur && cur[3].visit_ == S.visit_) return;
  }
  let use: Use | undefined;
  const existing = form && forms.get(form);
  if (isOpen(existing)) {
    if (!visited(event)) return;
    settle();
    if (forms.get(form!) == existing && existing!.visit_ == S.visit_) {
      const clean = watchForm(form!, 0);
      if (
        clean
          ? form!.closest(SEARCH) ||
            (!form!.contains(target) && isPrivate(form!))
          : !formOf(target)
      )
        return;
      if (!clean) watchForm(form!);
      use = existing;
    }
  }
  if (!use) {
    use = touched(event);
    if (!use) return;
    // Changing it again after it was sent is another try.
    if (!isOpen(use)) {
      use.sent_ = use.open_ = false;
      record(
        FEATURE,
        "#form_start",
        { ...use.form_, hesitationMs: since(use.focused_) },
        use.visit_,
      );
      use.started_ = now();
      if (form) watchForm(form);
    }
  }
  use.last_ = nameOf(target) ?? use.last_;
  last = [target, form, key, use];
});

listen("submit", FEATURE, (event) => {
  const use = touched(event);
  if (use) {
    watchForm(event.target as HTMLFormElement, 1);
    use.open_ = attempt(use);
  }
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
  reset();
  for (const use of left)
    if (isOpen(use)) send(use, "abandon", { lastField: use.last_ });
});
S.modes_.push((mode) => mode != "active" && reset());

api.beginFormAttempt = (form) => {
  settle();
  const use = form instanceof window.Element ? useOf(form) : undefined;
  // The browser's own submission of this form is already recorded.
  if (!use || !(use.open_ || attempt(use))) return;
  watchForm(form as HTMLFormElement, 1);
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

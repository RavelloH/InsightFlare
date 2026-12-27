// What the form plugins share: which forms count and how to tell them apart.
import { isPrivate } from "./elementsCore";
import { nameOf } from "./elementsName";
import { listen } from "./listen";
import { addressOf } from "./targets";

export const SEARCH = "[role=search],search";
const FIELD =
  "input" +
  "hidden submit button image reset"
    .split(" ")
    .map((type) => `:not([type=${type}])`)
    .join("") +
  ",select,textarea";

/** Not for searches, which have a plugin of their own, and forms that only
 * send hidden values. */
export function formOf(element: Element) {
  const form: HTMLFormElement | null =
    (element as HTMLInputElement).form ?? element.closest("form");
  return form &&
    !isPrivate(form) &&
    form.querySelector(FIELD) &&
    !form.closest(SEARCH) &&
    !form.querySelector(SEARCH + ",input[type=search],input[role=searchbox]")
    ? form
    : undefined;
}

/** By name and address, or if that is not enough by its place on the page. */
export function identify(form: HTMLFormElement) {
  const name = nameOf(form);
  // A field called "action" hides the property.
  const raw = form.getAttribute("action");
  const action = raw ? addressOf(raw) : undefined;
  const all = [...document.forms];
  const known =
    name ||
    (action &&
      !all.some(
        (other) => other != form && other.getAttribute("action") == raw,
      ));
  return {
    form: name,
    action,
    index: known ? undefined : all.indexOf(form) + 1 || undefined,
  };
}
export type FormIdentity = ReturnType<typeof identify>;

export const now = () => performance.now();

/** Milliseconds since then, at most a day. */
export const since = (start?: number) =>
  start == null
    ? undefined
    : Math.min(86400000, Math.max(0, Math.round(now() - start)));

/** Identity key for a form control so renames or type changes bypass fast paths. */
export const fieldKey = (field: HTMLInputElement) =>
  `${field.type}\0${field.dataset.insightflareName ?? ""}\0${field.id}\0${field.name}`;

/** Per-form MutationObserver registry shared by form plugins. */
export function formWatcher(
  onRecords: (records: MutationRecord[]) => unknown,
  attributeFilter: string[],
  attributeOldValue?: boolean,
) {
  const map = new Map<HTMLFormElement, MutationObserver>();
  const watch = (form?: HTMLFormElement, mode?: 0 | 1) => {
    if (!form) {
      map.forEach((_, item) => watch(item, 1));
      return;
    }
    let observer = map.get(form);
    if (observer)
      return onRecords(observer.takeRecords()) || mode
        ? void (observer.disconnect(), map.delete(form))
        : 1;
    if (mode == null) {
      map.set(
        form,
        (observer = new MutationObserver((records) => {
          if (onRecords(records)) watch(form, 1);
        })),
      );
      observer.observe(form, {
        childList: true,
        subtree: true,
        attributeFilter,
        attributeOldValue,
      });
    }
  };
  return watch;
}

/** Trusted input/change listener shared by form plugins. */
export const onInput = (
  feature: string,
  handler: (event: Event, target: HTMLInputElement) => void,
) => {
  for (const type of ["input", "change"])
    listen(type, feature, (event) => {
      if (event.isTrusted) handler(event, event.target as HTMLInputElement);
    });
};

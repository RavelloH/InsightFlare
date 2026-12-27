// What the form plugins share: which forms count and how to tell them apart.
import { S, settle, type Visit } from "../kernel";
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

/** Trusted input/change listener with identity-aware fast path shared by form plugins. */
export function onInput(
  feature: string,
  handler: (
    event: Event,
    target: HTMLInputElement,
    form: HTMLFormElement | null,
  ) => Visit | null | undefined,
  single?: boolean,
) {
  let seen = new WeakMap<Element, [HTMLFormElement, string, Visit | null]>();
  const clear = () => {
    seen = new WeakMap();
  };
  for (const type of ["input", "change"])
    listen(type, feature, (event) => {
      if (!event.isTrusted) return;
      const target = event.target as HTMLInputElement;
      const form = target.form;
      const key =
        form &&
        [
          target.type,
          target.dataset.insightflareName,
          target.id,
          target.name,
        ].join("\0");
      const entry = seen.get(target);
      if (entry && entry[0] == form && entry[1] == key) {
        settle();
        if (seen.get(target) == entry && entry[2] == S.visit_) return;
      }
      const visit = handler(event, target, form);
      if (visit !== undefined && form) {
        if (single) clear();
        seen.set(target, [form, key as string, visit]);
      }
    });
  return clear;
}

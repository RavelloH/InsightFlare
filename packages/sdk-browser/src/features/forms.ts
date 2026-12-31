// What the form plugins share: which forms count and how to tell them apart.
import { isPrivate } from "./elementsCore";
import { nameOf } from "./elementsName";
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

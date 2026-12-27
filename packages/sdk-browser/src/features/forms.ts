// What the form plugins share: which forms count and how to tell them apart.
import { isPrivate } from "./elementsCore";
import { nameOf } from "./elementsName";
import { addressOf } from "./targets";

const SEARCH = '[role="search"],search';
const FIELD =
  "input" +
  ["hidden", "submit", "button", "image", "reset"]
    .map((type) => `:not([type="${type}"])`)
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
    !form.querySelector(
      SEARCH + ',input[type="search"],input[role="searchbox"]',
    )
    ? form
    : undefined;
}

function actionOf(form: HTMLFormElement) {
  // A field called "action" hides the property.
  const action = form.getAttribute("action");
  return action ? addressOf(action) : undefined;
}

/** By name and address, or if that is not enough by its place on the page. */
export function identify(form: HTMLFormElement) {
  const name = nameOf(form);
  const action = actionOf(form);
  const all = Array.from(document.forms);
  const known =
    name ||
    (action &&
      !all.some(
        (other) =>
          other != form &&
          other.getAttribute("action") == form.getAttribute("action"),
      ));
  return {
    form: name,
    action,
    index: known ? undefined : all.indexOf(form) + 1 || undefined,
  };
}
export type FormIdentity = ReturnType<typeof identify>;

/** Milliseconds since then, at most a day. */
export const since = (start?: number) =>
  start == null
    ? undefined
    : Math.min(86400000, Math.max(0, Math.round(performance.now() - start)));

/** Identity key for a form control so renames or type changes bypass fast paths. */
export const fieldKey = (field: HTMLInputElement) =>
  [
    field.type,
    field.getAttribute("data-insightflare-name"),
    field.id,
    field.name,
  ].join("\0");

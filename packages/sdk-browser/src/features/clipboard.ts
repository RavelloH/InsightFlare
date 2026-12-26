import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanText } from "@insightflare/sdk-core/privacy-text";
import { api } from "../kernel";
import { isPrivate, visited } from "./elementsCore";
import { nameOf } from "./elementsName";
import { MASKED } from "./elementsText";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "clipboard";
const CODE = "pre,code,samp,kbd";
const NAMED = "[data-insightflare-name]";

function send(
  element: Element,
  code: Element | null,
  value: string,
  hidden?: unknown,
) {
  const text = value.trim();
  if (!text || isPrivate(element)) return false;
  return record(FEATURE, "#copy", {
    name: nameOf(element.closest(NAMED) ?? code ?? element),
    type: code ? "code" : "text",
    text:
      cfg.clipboard!.recordText && !hidden && !element.closest(MASKED)
        ? cleanText(text.slice(0, 1000))
        : undefined,
    length: text.length,
  });
}

// What was selected on the page. The clipboard itself is never read.
listen("copy", FEATURE, (event) => {
  const path = visited(event);
  const selection = document.getSelection();
  if (
    !path ||
    !selection?.rangeCount ||
    path.some(
      (element) =>
        element.matches("input,textarea") ||
        (element as HTMLElement).isContentEditable,
    )
  )
    return;
  const text = String(selection);
  const range = selection.getRangeAt(0);
  const elementOf = (node: Node | null) =>
    node?.nodeType == 1 ? (node as Element) : node?.parentElement;
  // Selections often reach a little further than their text, so this looks for
  // the smallest part that has all of it.
  const plain = (value: string | null) => (value ?? "").replace(/\s+/g, "");
  let element = elementOf(range.startContainer);
  while (
    element?.parentElement &&
    !plain(element.textContent).includes(plain(text))
  )
    element = element.parentElement;
  const whole = elementOf(range.commonAncestorContainer);
  if (element && whole)
    send(
      element,
      element.closest(CODE),
      text,
      whole.closest(MASKED) ||
        Array.from(whole.querySelectorAll(MASKED)).some((part) =>
          range.intersectsNode(part),
        ),
    );
});

api.reportCopy = (element) =>
  element instanceof window.Element &&
  send(
    element,
    element.closest(CODE) ??
      // A box around one listing.
      (element.querySelectorAll("pre").length == 1
        ? element.querySelector("pre")
        : null),
    (element as HTMLElement).innerText ?? "",
    !!element.querySelector(MASKED),
  );

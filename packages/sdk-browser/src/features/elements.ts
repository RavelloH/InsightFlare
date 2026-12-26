// What may be read from an element: a name its developer wrote and, where the
// site allows it, the text visitors see on it.
import { cleanIdentifier, cleanText } from "@insightflare/sdk-core/privacy";

const PRIVATE = "[data-insightflare-ignore],[data-insightflare-private]";
export const MASKED = PRIVATE + ",[data-insightflare-mask]";

/** The elements an event passed through, innermost first and also inside open
 * shadow roots. Undefined if it is not the visitor's own or happened in a part
 * of the page that must be left alone. */
export function visited(event: Event): Element[] | undefined {
  if (!event.isTrusted) return;
  const path = event
    .composedPath()
    .filter((node) => (node as Node).nodeType == 1) as Element[];
  return path.some((element) => element.matches(PRIVATE)) ? undefined : path;
}

export const isPrivate = (element: Element) => !!element.closest(PRIVATE);

/** Never falls back to a label or text, which can hold anything. */
export function nameOf(element: Element, marker = "data-insightflare-name") {
  for (const attribute of [marker, "id", "name"]) {
    const name = cleanIdentifier(element.getAttribute(attribute) ?? "");
    if (name) return name;
  }
}

export const groupOf = (element: Element) =>
  cleanIdentifier(
    element
      .closest("[data-insightflare-group]")
      ?.getAttribute("data-insightflare-group") ?? "",
  );

export function textOf(element: Element, max = 64) {
  if (element.closest(MASKED) || element.querySelector(MASKED)) return;
  const text =
    element.getAttribute("aria-label")?.trim() ||
    (element.matches("input")
      ? (element as HTMLInputElement).value
      : (element as HTMLElement).innerText
    )?.trim() ||
    element.getAttribute("title") ||
    element.querySelector("img[alt]")?.getAttribute("alt");
  return text ? cleanText(text.slice(0, 1000), max) : undefined;
}

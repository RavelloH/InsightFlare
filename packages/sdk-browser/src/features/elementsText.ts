// Visible text on elements, respecting mask and privacy boundaries.
import { cleanText } from "@insightflare/sdk-core/privacy-text";
import { PRIVATE } from "./elementsCore";

export const MASKED = PRIVATE + ",[data-insightflare-mask]";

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

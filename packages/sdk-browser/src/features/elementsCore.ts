// Element privacy boundaries and event-path traversal without text or name helpers.
export const PRIVATE = "[data-insightflare-ignore],[data-insightflare-private]";

export const isPrivate = (element: Element) => !!element.closest(PRIVATE);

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

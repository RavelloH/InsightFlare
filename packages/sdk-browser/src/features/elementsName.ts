// Developer-authored names and groups on elements.
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";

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

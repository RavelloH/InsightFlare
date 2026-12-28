// Where elements of a page point, for the plugins that record it.
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { isWeb, target } from "./linkTarget";

/** Where something on the page points: a path, or a full address if it is not on
 * this site. */
export function addressOf(value: string) {
  try {
    const url = new URL(value, document.baseURI);
    const own = url.origin == location.origin;
    const to = isWeb(url)
      ? target(url, own ? "internal" : "outbound")
      : undefined;
    return to && cleanUrl((own ? "" : to.origin) + to.pathname);
  } catch {
    // Nowhere.
  }
}

// Addresses on a page that lead somewhere else.
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { S, type TargetType } from "../kernel";

export const isWeb = (url?: URL): url is URL =>
  !!url && /^https?:$/.test(url.protocol);

/** The address to record, after the page's transformUrl hook. */
export const target = (url: URL, type: TargetType) =>
  S.target_ ? S.target_(url, type) : url;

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

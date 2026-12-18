import { api, cleanUrl } from "../kernel";
import { listen } from "./listen";

listen("click", "outbound", (event) => {
  try {
    // The resolved href honours <base>; non-HTML links throw and are skipped.
    const url = new URL(
      ((event.target as Element).closest?.("a[href]") as HTMLAnchorElement)
        .href,
    );
    const domain = url.hostname;
    if (/^https?:$/.test(url.protocol) && domain != location.hostname)
      api.track("#outbound_click", { url: cleanUrl(url), domain });
  } catch {
    // Not an outbound HTTP link.
  }
});

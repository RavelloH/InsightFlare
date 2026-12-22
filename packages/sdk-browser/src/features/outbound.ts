import { api, cleanUrl, S } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { emitLink, onActivation } from "./linkActivation";
import { listen } from "./listen";

declare const cfg: RuntimeConfig;
declare const IF_OUTBOUND_URL_HOOK: boolean;

if (IF_OUTBOUND_URL_HOOK) {
  const approved = cfg.outboundUrlHookTargets!;
  onActivation(listen, 0, "outbound", (el) => {
    const anchor = el.closest<HTMLAnchorElement>("a[href]");
    if (!anchor?.getAttribute("href")?.trim()) return;
    try {
      // The DOM resolves the actual destination (including <base>).
      const { protocol, hostname, origin, pathname, username, password } =
        new URL(anchor.href);
      if (
        !/^https?:$/.test(protocol) ||
        hostname === location.hostname ||
        username ||
        password ||
        !approved.includes(origin + pathname)
      )
        return;
      const href = location.href,
        visit = S.visit_;
      const path = S.approvedTargetPath_!(origin, pathname, "outbound");
      if (
        !path ||
        !approved.includes(origin + path) ||
        location.href !== href ||
        S.visit_ !== visit
      )
        return;
      emitLink("outbound", "#outbound_click", {
        url: origin + path,
        domain: hostname,
      });
    } catch {
      // No raw-target fallback.
    }
  });
} else {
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
}

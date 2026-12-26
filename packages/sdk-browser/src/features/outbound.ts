import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { textOf } from "./elementsText";
import { onLink } from "./linkActivation";
import { record } from "./record";
import { isWeb, target } from "./targets";

declare const cfg: RuntimeConfig;

onLink("outbound", ({ link_, url_ }) => {
  if (
    !isWeb(url_) ||
    url_.hostname == location.hostname ||
    cfg.internalLinks?.hosts.includes(url_.hostname)
  )
    return;
  const to = target(url_, "outbound");
  const url = to && cleanUrl(to.href);
  if (url)
    record("outbound", "#outbound_click", {
      url,
      domain: to.hostname,
      text: cfg.outbound!.recordText ? textOf(link_!) : undefined,
    });
});

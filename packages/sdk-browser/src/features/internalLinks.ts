import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { excludesPath } from "@insightflare/sdk-core/privacy-path";
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { textOf } from "./elementsText";
import { LinkPlace, onLink } from "./linkActivation";
import { isWeb, target } from "./linkTarget";
import { record } from "./record";
import { samePage } from "./samePage";

declare const cfg: RuntimeConfig;
const links = cfg.internalLinks!;

onLink(
  LinkPlace.internalLinks,
  "internalLinks",
  ({ path_, link_, url_, event_ }) => {
    if (
      !isWeb(url_) ||
      (url_.origin != location.origin &&
        !links.hosts.includes(url_.hostname)) ||
      // A part of the same page, or a page of a site that navigates with #.
      (samePage(url_) && link_!.getAttribute("href")!.includes("#")) ||
      link_!.hasAttribute("download") ||
      links.files?.includes(url_.pathname.split(".").pop()!.toLowerCase()) ||
      path_.some((element) =>
        element.matches(
          "[data-insightflare-contact],[data-insightflare-share]",
        ),
      )
    )
      return;
    const to = target(url_, "internal");
    const path = to && cleanUrl(to.pathname);
    if (!path || excludesPath(links.excludePaths, path)) return;
    const frame = link_!.target.toLowerCase();
    record("internalLinks", "#internal_click", {
      path,
      host: to.hostname == location.hostname ? undefined : to.hostname,
      target:
        event_.button ||
        event_.ctrlKey ||
        event_.metaKey ||
        event_.shiftKey ||
        frame == "_blank"
          ? "new_tab"
          : !frame || frame == "_self"
            ? "same_tab"
            : "other",
      text: links.recordText ? textOf(link_!) : undefined,
    });
  },
);

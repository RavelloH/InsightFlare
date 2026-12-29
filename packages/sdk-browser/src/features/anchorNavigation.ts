import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { textOf } from "./elementsText";
import { LinkPlace, onLink } from "./linkActivation";
import { isWeb } from "./linkTarget";
import { record } from "./record";
import { samePage } from "./samePage";

declare const cfg: RuntimeConfig;

onLink(LinkPlace.anchorNavigation, "anchorNavigation", ({ link_, url_ }) => {
  // "#/path" and "#!path" are pages of a site that navigates with #.
  if (!isWeb(url_) || !samePage(url_) || !/^#[^!/]/.test(url_.hash)) return;
  let anchor: string | undefined;
  try {
    anchor = cleanIdentifier(decodeURIComponent(url_.hash.slice(1)));
  } catch {
    // Not a name.
  }
  if (anchor)
    record("anchorNavigation", "#anchor_navigation", {
      anchor,
      text: cfg.anchorNavigation!.recordText ? textOf(link_!) : undefined,
    });
  return true;
});

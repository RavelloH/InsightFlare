import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { textOf } from "./elementsText";
import { onLink, samePage } from "./linkActivation";
import { record } from "./record";
import { isWeb } from "./targets";

declare const cfg: RuntimeConfig;

onLink("anchorNavigation", ({ link_, url_ }) => {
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

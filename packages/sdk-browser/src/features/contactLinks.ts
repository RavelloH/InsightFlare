import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { nameOf } from "./elementsName";
import { LinkPlace, onLink } from "./linkActivation";
import { messenger } from "./messengerLinks";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const MARK = "data-insightflare-contact";
const SCHEMES: Record<string, string> = {
  "mailto:": "email",
  "tel:": "phone",
  "sms:": "sms",
};
const KNOWN = "email phone sms whatsapp telegram".split(" ");

// The text of these links is often the address itself, so it is never read.
onLink(LinkPlace.contactLinks, "contactLinks", ({ path_, link_, url_ }) => {
  const marked = path_.find((element) => element.hasAttribute(MARK));
  let channel: string | undefined;
  if (marked) {
    channel = marked.getAttribute(MARK)!;
    if (!KNOWN.includes(channel)) channel = "other";
  } else if (url_) {
    const chat = messenger(url_);
    channel = chat ? (chat[1] ? undefined : chat[0]) : SCHEMES[url_.protocol];
  }
  if (!channel) return;
  if (cfg.contactLinks!.channels.includes(channel))
    record("contactLinks", "#contact_click", {
      channel,
      name: nameOf((marked || link_)!),
    });
  return true;
});

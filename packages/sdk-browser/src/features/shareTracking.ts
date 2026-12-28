import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { api, S, settle } from "../kernel";
import { LinkPlace, onLink } from "./linkActivation";
import { target } from "./linkTarget";
import { messenger } from "./messengerLinks";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const MARK = "data-insightflare-share";
const KNOWN = "native copy_link facebook x linkedin whatsapp telegram".split(
  " ",
);
const ADDRESSES: Array<[channel: string, address: RegExp]> = [
  [
    "x",
    /^https?:\/\/(?:\w+\.)?(?:x|twitter)\.com\/(?:share\b|intent\/(?:tweet|post))/,
  ],
  [
    "facebook",
    /^https?:\/\/(?:\w+\.)?facebook\.com\/(?:sharer|share\.php|dialog\/share)/,
  ],
  [
    "linkedin",
    /^https?:\/\/(?:\w+\.)?linkedin\.com\/(?:shareArticle|sharing\/)/,
  ],
];

const known = (channel: string) =>
  KNOWN.includes(channel) ? channel : "other";

function channelOf(url: URL) {
  const chat = messenger(url);
  return chat
    ? chat[1] && chat[0]
    : ADDRESSES.find(([, address]) => address.test(url.href))?.[0];
}

/** The shared page, only if it is one of this site. */
function sharedPath({ searchParams }: URL) {
  for (const name of ["url", "u", "href", "text"]) {
    const found = /https?:\/\/\S+/.exec(searchParams.get(name) ?? "");
    if (!found) continue;
    try {
      const page = new URL(found[0]);
      const to =
        page.origin == location.origin ? target(page, "internal") : undefined;
      return to && cleanUrl(to.pathname);
    } catch {
      return;
    }
  }
}

const send = (channel: string, action: string, path?: string) =>
  cfg.shareTracking!.channels.includes(channel) &&
  record("shareTracking", "#share", { channel, action, path });

onLink(LinkPlace.shareTracking, "shareTracking", ({ path_, url_ }) => {
  const marked = path_.find((element) => element.hasAttribute(MARK));
  const linked = url_ && channelOf(url_);
  const channel = marked ? known(marked.getAttribute(MARK)!) : linked;
  if (!channel) return;
  send(channel, "intent", linked ? sharedPath(url_) : undefined);
  return true;
});

api.beginShare = (name) => {
  settle();
  const channel = known(name);
  const epoch = S.epoch_;
  const visit = S.visit_;
  if (!send(channel, "intent")) return;
  let done = false;
  return (result) => {
    settle();
    if (
      done ||
      epoch != S.epoch_ ||
      visit != S.visit_ ||
      !["completed", "failed", "cancelled"].includes(result)
    )
      return false;
    done = true;
    return send(channel, result);
  };
};

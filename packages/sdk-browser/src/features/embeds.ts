// Players of other sites, which answer messages about what they are playing.
// Their own scripts are not needed for that.
import { cleanText } from "@insightflare/sdk-core/privacy-text";
import { allowed, off, S, syncMode } from "../kernel";
import { isPrivate } from "./elementsCore";
import { nameOf } from "./elementsName";
import { MASKED } from "./elementsText";
import { listen } from "./listen";
import { finish, type Player } from "./playback";

export interface Embed extends Player {
  frame_: HTMLIFrameElement;
  src_: string;
  /** It has sent something since it was loaded. */
  heard_?: boolean;
  asked_?: boolean;
  id_?: string;
  title_?: string;
  at_?: number;
  rate_?: number;
  /** Moving decoration, until somebody turns the sound on. */
  silent_: boolean;
}

type Provider = [
  feature: "youtube" | "vimeo",
  src: RegExp,
  receive: (embed: Embed, message: Record<string, unknown>) => void,
  clicked: (embed: Embed) => void,
];

const MAX_FAST_POLLS = 5;
const FAST_POLL_MS = 1000;
const SLOW_POLL_MS = 5000;
const embeds = new WeakMap<HTMLIFrameElement, Embed>();
const sources = new WeakMap<MessageEventSource, Embed>();
const providers: Provider[] = [];

function embedOf(
  [feature, src]: Provider,
  frame: HTMLIFrameElement,
): Embed | undefined {
  const id = src.exec(frame.src);
  if (!id || isPrivate(frame)) return;
  let embed = embeds.get(frame);
  if (embed && (embed.feature_ != feature || embed.src_ != frame.src)) {
    finish(embed);
    embed = undefined;
  }
  if (!embed)
    embeds.set(
      frame,
      (embed = {
        feature_: feature,
        frame_: frame,
        src_: frame.src,
        id_: id[1],
        silent_:
          /[?&]background=1/.test(frame.src) ||
          (/[?&]autoplay=1/.test(frame.src) &&
            /[?&]mute[d]?=1/.test(frame.src)),
        describe_: () => ({
          provider: feature,
          type: "video",
          name: nameOf(frame),
          videoId: embed!.id_,
          title:
            embed!.title_ && !frame.closest(MASKED)
              ? cleanText(embed!.title_)
              : undefined,
        }),
      }),
    );
  return embed;
}

/** The page does not see a click on a player, only that it lost the focus, and
 * not even that when the visitor goes on to another player. */
let looking: ReturnType<typeof setTimeout> | undefined;
let polledFrame: HTMLIFrameElement | undefined;
let polledSrc: string | undefined;
let polledPending: Provider | undefined;
let polls = 0;

const hasProvider = () => providers.some(([feature]) => !off(feature));

function stopLooking() {
  polledFrame = polledSrc = polledPending = undefined;
  polls = 0;
}

function look() {
  looking = undefined;
  syncMode();
  const frame = document.activeElement;
  if (!allowed() || !hasProvider() || frame?.localName != "iframe")
    return stopLooking();
  const iframe = frame as HTMLIFrameElement;
  const src = iframe.src;
  const changed = iframe != polledFrame || src != polledSrc;
  if (changed) {
    polledFrame = iframe;
    polledSrc = src;
    polls = 0;
    polledPending = providers.find(([, re]) => re.test(src));
  }
  if (polledPending && (changed || polls >= MAX_FAST_POLLS)) {
    if (!off(polledPending[0])) {
      const embed = embedOf(polledPending, iframe);
      if (embed) {
        if (!embed.heard_ && !embed.asked_) {
          embed.asked_ = true;
          polledPending[3](embed);
        }
        if (embed.heard_ || embed.asked_) polledPending = undefined;
      }
    }
  }
  if (!allowed() || !hasProvider()) return stopLooking();
  looking = setTimeout(
    look,
    ++polls < MAX_FAST_POLLS ? FAST_POLL_MS : SLOW_POLL_MS,
  );
}
S.modes_.push(() => {
  if (allowed()) return;
  clearTimeout(looking);
  looking = undefined;
  stopLooking();
});

listen("message", "embeds", (event) => {
  const { origin, source, data } = event as MessageEvent;
  if (!source) return;
  const prefix = origin + "/";
  const provider = providers.find(
    ([feature, src]) => !off(feature) && src.test(prefix),
  );
  if (!provider) return;
  let message: unknown = data;
  try {
    if (typeof data == "string") message = JSON.parse(data);
  } catch {
    return;
  }
  if (!message || typeof message != "object") return;
  let embed = sources.get(source);
  if (embed) {
    const frame = embed.frame_;
    if (
      embed.feature_ != provider[0] ||
      !frame.isConnected ||
      frame.contentWindow != source ||
      embed.src_ != frame.src ||
      !frame.src.startsWith(prefix)
    ) {
      sources.delete(source);
      if (embed.src_ != frame.src && !isPrivate(frame)) {
        finish(embed);
        if (embeds.get(frame) == embed) embeds.delete(frame);
      }
      embed = undefined;
    } else if (isPrivate(frame)) {
      return;
    }
  }
  if (!embed) {
    const frame = Array.from(document.querySelectorAll("iframe")).find(
      (item) => item.contentWindow == source && item.src.startsWith(prefix),
    );
    embed = frame && embedOf(provider, frame);
    if (!embed) return;
    sources.set(source, embed);
  }
  embed.heard_ = true;
  provider[2](embed, message as Record<string, unknown>);
});

listen("blur", "embeds", (event) => {
  if (event.target != window) return;
  stopLooking();
  clearTimeout(looking);
  looking = hasProvider() ? setTimeout(look) : undefined;
});

/** `src` matches the address of a player and finds the ID in it. */
export function watchEmbeds(
  feature: "youtube" | "vimeo",
  src: RegExp,
  receive: (embed: Embed, message: Record<string, unknown>) => void,
  /** The visitor has clicked on a player that has not sent anything yet. */
  clicked: (embed: Embed) => void,
) {
  providers.push([feature, src, receive, clicked]);
}

/** The player shows this video now. */
export function showing(embed: Embed, id: unknown) {
  if (id == null || String(id) == embed.id_) return;
  finish(embed);
  embed.id_ = String(id);
  embed.title_ = embed.duration_ = undefined;
  embed.failed_ = false;
}

export const post = (embed: Embed, message: object) => {
  syncMode();
  const target =
    allowed() && embed.frame_.src == embed.src_ && !isPrivate(embed.frame_)
      ? embed.frame_.contentWindow
      : null;
  if (target) {
    try {
      target.postMessage(
        JSON.stringify(message),
        new URL(embed.frame_.src).origin,
      );
      return true;
    } catch {
      // Frame src may be cleared or invalid during SPA unmount.
    }
  }
  if (!embed.heard_) {
    embed.asked_ = false;
    if (embed.frame_ == polledFrame && embed.src_ == polledSrc)
      polledPending = providers.find(([feature]) => feature == embed.feature_);
  }
  return false;
};

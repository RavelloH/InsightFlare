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

export const [watchEmbeds, post, showing] = (() => {
  const cache = new WeakMap<object, Embed>();
  const providers: Provider[] = [];

  function embedOf(
    [feature, src]: Provider,
    frame: HTMLIFrameElement,
  ): Embed | undefined {
    const url = frame.src;
    const id = src.exec(url);
    if (!id || isPrivate(frame)) return;
    let embed = cache.get(frame);
    if (embed && embed.src_ != url) {
      finish(embed);
      embed = undefined;
    }
    if (!embed)
      cache.set(
        frame,
        (embed = {
          feature_: feature,
          frame_: frame,
          src_: url,
          id_: id[1],
          silent_:
            /[?&]background=1/.test(url) ||
            (/[?&]autoplay=1/.test(url) && /[?&]mute[d]?=1/.test(url)),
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
  let polledProvider: Provider | undefined;
  let polledDone: boolean | undefined;
  let polls = 0;

  const ready = () => allowed() && providers.some((p) => !off(p[0]));

  function stop() {
    clearTimeout(looking);
    looking = polledFrame = undefined;
  }

  function look() {
    looking = undefined;
    syncMode();
    const frame = document.activeElement as HTMLIFrameElement | null;
    if (!ready() || frame?.localName != "iframe") return stop();
    const url = frame.src;
    const changed = frame != polledFrame || url != polledSrc;
    if (changed) {
      polledFrame = frame;
      polledSrc = url;
      polls = 0;
      polledDone = !(polledProvider = providers.find((p) => p[1].test(url)));
    }
    if (!polledDone && (changed || polls >= 5) && !off(polledProvider![0])) {
      const embed = embedOf(polledProvider!, frame);
      if (embed) {
        if (!embed.heard_ && !embed.asked_) {
          embed.asked_ = true;
          polledProvider![3](embed);
        }
        polledDone = embed.heard_ || embed.asked_;
      }
    }
    if (ready()) looking = setTimeout(look, ++polls < 5 ? 1e3 : 5e3);
    else stop();
  }
  S.modes_.push(() => {
    if (!allowed()) stop();
  });

  listen("message", "embeds", (event) => {
    let { origin, source, data } = event as MessageEvent;
    const prefix = origin + "/";
    const provider =
      source && providers.find((p) => !off(p[0]) && p[1].test(prefix));
    if (!provider) return;
    try {
      if (typeof data == "string") data = JSON.parse(data);
    } catch {
      return;
    }
    if (!data || typeof data != "object") return;
    const match = (item: HTMLIFrameElement) =>
      item.contentWindow == source && item.src.startsWith(prefix);
    let embed = cache.get(source!);
    if (embed) {
      const frame = embed.frame_;
      const url = frame.src;
      if (frame.isConnected && embed.src_ == url && match(frame)) {
        if (isPrivate(frame)) return;
      } else {
        cache.delete(source!);
        if (
          embed.src_ != url &&
          cache.get(frame) == embed &&
          !isPrivate(frame)
        ) {
          finish(embed);
          cache.delete(frame);
        }
        embed = undefined;
      }
    }
    if (!embed) {
      const frame = [...document.querySelectorAll("iframe")].find(match);
      if (!(embed = frame && embedOf(provider, frame))) return;
      cache.set(source!, embed);
    }
    embed.heard_ = true;
    provider[2](embed, data as Record<string, unknown>);
  });

  listen("blur", "embeds", (event) => {
    if (event.target != window) return;
    stop();
    if (ready()) looking = setTimeout(look);
  });

  /** `src` matches the address of a player and finds the ID in it. */
  const watchEmbeds = (...provider: Provider) => providers.push(provider);

  function post(embed: Embed, message: object) {
    syncMode();
    const frame = embed.frame_;
    const target =
      allowed() &&
      frame.src == embed.src_ &&
      !isPrivate(frame) &&
      frame.contentWindow;
    if (target) {
      try {
        target.postMessage(JSON.stringify(message), new URL(embed.src_).origin);
        return true;
      } catch {
        // Frame src may be cleared or invalid during SPA unmount.
      }
    }
    if (!embed.heard_) {
      embed.asked_ = false;
      if (frame == polledFrame) polledDone = false;
    }
    return false;
  }

  /** The player shows this video now. */
  function showing(embed: Embed, id: unknown) {
    if (id != null && (id = "" + id) != embed.id_) {
      finish(embed);
      embed.id_ = id as string;
      embed.title_ = embed.duration_ = undefined;
      embed.failed_ = false;
    }
  }

  return [watchEmbeds, post, showing] as const;
})();

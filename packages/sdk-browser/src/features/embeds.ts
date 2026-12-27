// Players of other sites, which answer messages about what they are playing.
// Their own scripts are not needed for that.
import { cleanText } from "@insightflare/sdk-core/privacy-text";
import { allowed, S, syncMode } from "../kernel";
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

const embeds = new WeakMap<HTMLIFrameElement, Embed>();
const visits: Array<(frame: HTMLIFrameElement) => void> = [];

/** The page does not see a click on a player, only that it lost the focus, and
 * not even that when the visitor goes on to another player. */
let looking: ReturnType<typeof setTimeout> | undefined;
function look() {
  looking = undefined;
  syncMode();
  if (!allowed()) return;
  const frame = document.activeElement;
  if (frame?.localName != "iframe") return;
  for (const visit of visits) visit(frame as HTMLIFrameElement);
  if (allowed()) looking = setTimeout(look, 1000);
}

S.modes_.push(() => {
  if (allowed()) return;
  clearTimeout(looking);
  looking = undefined;
});

/** `src` matches the address of a player and finds the ID in it. */
export function watchEmbeds(
  feature: "youtube" | "vimeo",
  src: RegExp,
  receive: (embed: Embed, message: Record<string, unknown>) => void,
  /** The visitor has clicked on a player that has not sent anything yet. */
  clicked: (embed: Embed) => void,
) {
  function embedOf(frame: HTMLIFrameElement) {
    const id = src.exec(frame.src);
    if (!id || isPrivate(frame)) return;
    let embed = embeds.get(frame);
    if (embed && embed.src_ != frame.src) {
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

  listen("message", feature, (event) => {
    const { origin, source, data } = event as MessageEvent;
    if (!src.test(origin + "/")) return;
    const frame = Array.from(document.querySelectorAll("iframe")).find(
      (item) =>
        item.contentWindow == source && item.src.startsWith(origin + "/"),
    );
    const embed = frame && embedOf(frame);
    if (!embed) return;
    let message: unknown = data;
    try {
      if (typeof data == "string") message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message || typeof message != "object") return;
    embed.heard_ = true;
    receive(embed, message as Record<string, unknown>);
  });

  visits.push((frame) => {
    const embed = embedOf(frame);
    if (!embed || embed.heard_ || embed.asked_) return;
    embed.asked_ = true;
    clicked(embed);
  });
  listen("blur", feature, (event) => {
    if (event.target != window || looking) return;
    looking = setTimeout(look);
  });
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
  if (!allowed() || embed.frame_.src != embed.src_ || isPrivate(embed.frame_))
    return false;
  try {
    const target = embed.frame_.contentWindow;
    if (!target) return false;
    target.postMessage(
      JSON.stringify(message),
      new URL(embed.frame_.src).origin,
    );
    return true;
  } catch {
    // Frame src may be cleared or invalid during SPA unmount.
    return false;
  }
};

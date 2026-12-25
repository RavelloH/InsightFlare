import { post, showing, watchEmbeds } from "./embeds";
import { failed, finish, paused, playing } from "./playback";

const EVENTS = [
  "playing",
  "timeupdate",
  "pause",
  "seeking",
  "ended",
  "volumechange",
  "playbackratechange",
  "error",
  "loaded",
];

/** What a player says about itself. It tells every page that asks, so this does
 * not get in the way of a page that uses the player's own script. */
interface Data {
  seconds?: number;
  duration?: number;
  volume?: number;
  muted?: boolean;
  playbackRate?: number;
  id?: number;
  name?: string;
  method?: string;
}

const ask = (embed: Parameters<typeof post>[0]) => {
  for (const value of EVENTS)
    post(embed, { method: "addEventListener", value });
  post(embed, { method: "getVideoTitle" });
};

watchEmbeds(
  "vimeo",
  /^https:\/\/player\.vimeo\.com\/(?:video\/(\d+))?/,
  (embed, message) => {
    const { event, method, value } = message;
    const data = (message.data ?? {}) as Data;
    if (method == "getVideoTitle" && typeof value == "string")
      embed.title_ = value;
    if (event == "ready") ask(embed);
    if (event == "loaded") {
      showing(embed, data.id);
      post(embed, { method: "getVideoTitle" });
    }
    if (event == "volumechange" && data.volume && !data.muted)
      embed.silent_ = false;
    if (event == "playbackratechange") embed.rate_ = data.playbackRate;
    // Without a method: a page asked for something that did not work.
    if (event == "error" && (!data.method || data.method == "ready"))
      failed(
        embed,
        data.name == "NotFoundError"
          ? "unavailable"
          : /^(?:Privacy|Password)Error$/.test(data.name!)
            ? "blocked"
            : data.name == "UnsupportedError"
              ? "unsupported"
              : "unknown",
      );
    if (event == "seeking") paused(embed);
    if (data.duration) embed.duration_ = data.duration;
    if (typeof data.seconds != "number" || embed.silent_) return;
    if (event == "playing" || event == "timeupdate" || embed.play_) {
      // Somebody can also jump while it is paused.
      if (event == "timeupdate" && embed.at_ == data.seconds) return;
      if (event != "seeking") playing(embed, data.seconds, embed.rate_);
      embed.at_ = data.seconds;
      if (event == "pause") paused(embed);
      if (event == "ended") finish(embed, true);
    }
  },
  ask,
);

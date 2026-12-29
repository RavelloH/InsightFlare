import { post, showing, watchEmbeds } from "./embeds";
import { failed, finish, paused, playing } from "./playback";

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

(() => {
  const TITLE = "getVideoTitle";
  const ask = (embed: Parameters<typeof post>[0]) => {
    for (const value of "playing timeupdate pause seeking ended volumechange playbackratechange error loaded".split(
      " ",
    ))
      post(embed, { method: "addEventListener", value });
    post(embed, { method: TITLE });
  };

  watchEmbeds(
    "vimeo",
    /^https:\/\/player\.vimeo\.com\/(?:video\/(\d+))?/,
    (embed, message) => {
      const { event, method, value } = message;
      const data = (message.data ?? {}) as Data;
      const { seconds, duration } = data;
      const isTimeUpdate = event == "timeupdate";
      const isSeeking = event == "seeking";
      if (method == TITLE && typeof value == "string") embed.title_ = value;
      if (event == "ready") ask(embed);
      if (event == "loaded") {
        showing(embed, data.id);
        post(embed, { method: TITLE });
      }
      if (event == "volumechange" && data.volume && !data.muted)
        embed.silent_ = false;
      if (event == "playbackratechange") embed.rate_ = data.playbackRate;
      // Without a method: a page asked for something that did not work.
      if (event == "error" && (!data.method || data.method == "ready"))
        failed(
          embed,
          (
            {
              NotFoundError: "unavailable",
              PrivacyError: "blocked",
              PasswordError: "blocked",
              UnsupportedError: "unsupported",
            } as const
          )[data.name as "NotFoundError"],
        );
      if (isSeeking) paused(embed);
      if (duration) embed.duration_ = duration;
      if (typeof seconds != "number" || embed.silent_) return;
      if (event == "playing" || isTimeUpdate || embed.play_) {
        // Somebody can also jump while it is paused.
        if (isTimeUpdate && embed.at_ == seconds) return;
        if (!isSeeking) playing(embed, seconds, embed.rate_);
        embed.at_ = seconds;
        if (event == "pause") paused(embed);
        if (event == "ended") finish(embed, true);
      }
    },
    ask,
  );
})();

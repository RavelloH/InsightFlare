import { allowed, S, syncMode } from "../kernel";
import { type Embed, post, showing, watchEmbeds } from "./embeds";
import { failed, finish, paused, playing } from "./playback";

/** What a player says about itself, a few changed values at a time. */
interface Info {
  /** 0 ended, 1 playing, 2 paused, 3 loading. */
  playerState?: number;
  currentTime?: number;
  duration?: number;
  playbackRate?: number;
  muted?: boolean;
  volume?: number;
  videoData?: { video_id?: string; title?: string; isLive?: boolean };
}

(() => {
  const states = new WeakMap<object, number | undefined>();
  const pending = new Map<Embed, ReturnType<typeof setTimeout>>();

  S.modes_.push(() => {
    if (allowed()) return;
    for (const [embed, timer] of pending) {
      clearTimeout(timer);
      embed.asked_ = false;
    }
    pending.clear();
  });

  watchEmbeds(
    "youtube",
    /^https:\/\/www\.youtube(?:-nocookie)?\.com\/(?:embed\/(?!videoseries)([\w-]{11})|embed\/)?/,
    (embed, { event, info }) => {
      if (event == "onError")
        return failed(
          embed,
          info == 100
            ? "unavailable"
            : info == 101 || info == 150
              ? "blocked"
              : undefined,
        );
      if (!info || typeof info != "object") return;
      const { videoData, playerState, currentTime, duration, playbackRate } =
        info as Info;
      if (videoData) {
        showing(embed, videoData.video_id || null);
        embed.title_ = videoData.title || embed.title_;
      }
      if (duration) embed.duration_ = duration;
      if (videoData?.isLive) embed.duration_ = undefined;
      if (playbackRate) embed.rate_ = playbackRate;
      if ((info as Info).muted === false && (info as Info).volume)
        embed.silent_ = false;
      if (playerState != null) states.set(embed, playerState);
      if (embed.silent_) return;
      const state = states.get(embed);
      if (currentTime != null && (state == 1 || embed.play_))
        playing(embed, currentTime, embed.rate_);
      if (state == 0) finish(embed, true);
      else if (state != 1) paused(embed);
    },
    (embed) => {
      // A player only answers the last one who asked. The page's own script must
      // stay that one, or it never learns that its player is ready. It gets some
      // time to ask, because scripts often load with the first click.
      if (/[?&]enablejsapi=1/.test(embed.src_))
        pending.set(
          embed,
          setTimeout(() => {
            pending.delete(embed);
            syncMode();
            if (!allowed()) embed.asked_ = false;
            else if (
              !embed.heard_ &&
              !(window as { YT?: unknown }).YT &&
              !document.querySelector('script[src*="youtube.com/iframe_api"]')
            )
              post(embed, { event: "listening", channel: "widget" });
          }, 1e3),
        );
    },
  );
})();

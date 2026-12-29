import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { MediaType } from "@insightflare/sdk-core/media";
import { cleanText } from "@insightflare/sdk-core/privacy-text";
import { isPrivate } from "./elementsCore";
import { nameOf } from "./elementsName";
import { MASKED } from "./elementsText";
import { listen } from "./listen";
import { failed, finish, paused, type Player, playing } from "./playback";
import { addressOf } from "./targets";

declare const cfg: RuntimeConfig;
(() => {
  const FEATURE = "htmlMedia";
  const players = new WeakMap<HTMLMediaElement, Player>();

  for (const type of "playing timeupdate volumechange pause seeking ended emptied error".split(
    " ",
  ))
    listen(type, FEATURE, (event) => {
      const target = event.target as Element;
      if (!event.isTrusted || target.nodeType != 1) return;
      const media = (
        target.matches("source") ? target.parentElement : target
      ) as HTMLMediaElement;
      if (!media?.matches("video,audio") || isPrivate(media)) return;
      const kind = media.localName as MediaType;
      if (!cfg[FEATURE]!.types.includes(kind)) return;
      let player = players.get(media);
      if (!player)
        players.set(
          media,
          (player = {
            feature_: FEATURE,
            describe_: () => ({
              provider: "html5",
              type: kind,
              name: nameOf(media),
              src: addressOf(media.currentSrc),
              title: media.closest(MASKED)
                ? undefined
                : cleanText(
                    media.title || media.getAttribute("aria-label") || "",
                  ),
            }),
          }),
        );
      // Moving decoration. It counts once somebody turns the sound on.
      if (
        !player.play_ &&
        (media.muted || !media.volume) &&
        (media.autoplay || media.loop)
      )
        return;
      // By now, an emptied player has forgotten what it was playing.
      if (type == "emptied") {
        finish(player);
        player.failed_ = false;
        return;
      }
      const { duration, paused: isPaused } = media;
      player.duration_ = isFinite(duration) ? duration : undefined;
      if (type == "seeking") paused(player);
      else if (type == "error") {
        if (target == media)
          failed(
            player,
            ",aborted,network,decode,unsupported".split(",")[
              media.error?.code as number
            ] as Parameters<typeof failed>[1],
          );
        // Of several files the browser takes the first that works.
        else if ([...media.querySelectorAll("source")].pop() == target)
          failed(player, "unsupported");
      } else if (player.play_ || !(isPaused || media.ended)) {
        if (!media.seeking)
          playing(player, media.currentTime, media.playbackRate);
        if (type == "ended") finish(player, true);
        else if (isPaused) paused(player);
      }
    });
})();

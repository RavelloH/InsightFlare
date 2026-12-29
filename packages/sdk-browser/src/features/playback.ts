// Counts how much of a video or audio was played, the same way for every kind
// of player. Reported once it starts and once it is over.
import type { MediaError, MediaType } from "@insightflare/sdk-core/media";
import { S, settle, type Visit } from "../kernel";
import { onLeave } from "./leave";
import { record } from "./record";

export interface Player {
  feature_: "htmlMedia" | "youtube" | "vimeo";
  /** Read when it starts: by the end, the player may show something else. */
  describe_: () => {
    provider: string;
    type: MediaType;
    name?: string;
    src?: string;
    videoId?: string;
    title?: string;
  };
  /** Seconds; undefined for a live stream. */
  duration_?: number;
  play_?: Play;
  failed_?: boolean;
}

interface Play {
  facts_: object;
  visit_: Visit | null;
  /** Where it was last, and when. Undefined after a jump or a break. */
  at_?: number;
  seen_: number;
  played_: number;
  parts_: Array<[from: number, to: number]>;
  completed_?: boolean;
}

export const [playing, paused, finish, failed] = (() => {
  const active = new Set<Player>();
  const { min, max, round } = Math;

  const ms = (seconds: number) => min(864e5, max(0, round(seconds * 1e3)));

  const emit = (
    player: Player,
    name: string,
    fields: object,
    visit?: Visit | null,
  ) =>
    record(
      player.feature_,
      "#media_" + name,
      {
        ...fields,
        durationMs: player.duration_ ? ms(player.duration_) : undefined,
      },
      visit,
    );

  /** It is playing, and has got as far as `at`. */
  function playing(player: Player, at: number, rate = 1) {
    // On a new page this ends the current play first.
    settle();
    const now = performance.now();
    let play = player.play_;
    if (!play) {
      const facts_ = player.describe_();
      if (!emit(player, "start", facts_)) return;
      player.play_ = play = {
        facts_,
        visit_: S.visit_ ?? null,
        seen_: now,
        played_: 0,
        parts_: [],
      };
      player.failed_ = false;
      active.add(player);
    }
    let from = play.at_;
    if (
      from != null &&
      at > from &&
      // More than could have been played is a jump.
      at - from <= ((now - play.seen_) / 1e3) * rate + 1
    ) {
      play.played_ += (at - from) / rate;
      let to = at;
      play.parts_ = [
        ...play.parts_.filter((part) => {
          if (part[1] < from! || part[0] > to) return true;
          from = min(from!, part[0]);
          to = max(to, part[1]);
        }),
        [from, to],
      ];
      // One that repeats never says that it has ended.
      if (player.duration_ && at >= player.duration_ - 1)
        play.completed_ = true;
    }
    play.at_ = at;
    play.seen_ = now;
  }

  /** Paused, or about to jump. */
  function paused(player: Player) {
    if (player.play_) player.play_.at_ = undefined;
  }

  function finish(player: Player, completed?: boolean) {
    const play = player.play_;
    if (!play) return;
    player.play_ = undefined;
    active.delete(player);
    const seen = play.parts_.reduce((sum, [from, to]) => sum + to - from, 0);
    emit(
      player,
      "end",
      {
        ...play.facts_,
        playedMs: ms(play.played_),
        watchedPercent: player.duration_
          ? min(100, round((seen / player.duration_) * 100))
          : undefined,
        completed: !!(completed || play.completed_),
      },
      play.visit_,
    );
  }

  function failed(player: Player, error?: MediaError) {
    if (player.failed_) return;
    player.failed_ = true;
    emit(
      player,
      "error",
      { ...player.describe_(), error: error || "unknown" },
      player.play_?.visit_,
    );
  }

  onLeave(() => active.forEach((player) => finish(player)));
  S.modes_.push((mode) => {
    if (mode == "active") return;
    for (const player of active) player.play_ = undefined;
    active.clear();
  });

  return [playing, paused, finish, failed] as const;
})();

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

const active = new Set<Player>();

const ms = (seconds: number) =>
  Math.min(86400000, Math.max(0, Math.round(seconds * 1000)));

const lengthOf = ({ duration_ }: Player) =>
  duration_ ? { durationMs: ms(duration_) } : {};

function add(play: Play, from: number, to: number) {
  const parts = play.parts_.filter((part) => {
    if (part[1] < from || part[0] > to) return true;
    from = Math.min(from, part[0]);
    to = Math.max(to, part[1]);
  });
  play.parts_ = [...parts, [from, to]];
}

/** It is playing, and has got as far as `at`. */
export function playing(player: Player, at: number, rate = 1) {
  // On a new page this ends the current play first.
  settle();
  const now = performance.now();
  let play = player.play_;
  if (!play) {
    const facts_ = player.describe_();
    if (
      !record(player.feature_, "#media_start", {
        ...facts_,
        ...lengthOf(player),
      })
    )
      return;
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
  const from = play.at_;
  if (
    from != null &&
    at > from &&
    // More than could have been played is a jump.
    at - from <= ((now - play.seen_) / 1000) * rate + 1
  ) {
    play.played_ += (at - from) / rate;
    add(play, from, at);
    // One that repeats never says that it has ended.
    if (player.duration_ && at >= player.duration_ - 1) play.completed_ = true;
  }
  play.at_ = at;
  play.seen_ = now;
}

/** Paused, or about to jump. */
export function paused(player: Player) {
  if (player.play_) player.play_.at_ = undefined;
}

export function finish(player: Player, completed?: boolean) {
  const play = player.play_;
  if (!play) return;
  player.play_ = undefined;
  active.delete(player);
  const { duration_ } = player;
  const seen = play.parts_.reduce((sum, [from, to]) => sum + to - from, 0);
  record(
    player.feature_,
    "#media_end",
    {
      ...play.facts_,
      ...lengthOf(player),
      playedMs: ms(play.played_),
      watchedPercent: duration_
        ? Math.min(100, Math.round((seen / duration_) * 100))
        : undefined,
      completed: !!(completed || play.completed_),
    },
    play.visit_,
  );
}

export function failed(player: Player, error: MediaError) {
  if (player.failed_) return;
  player.failed_ = true;
  record(
    player.feature_,
    "#media_error",
    { ...player.describe_(), ...lengthOf(player), error },
    player.play_?.visit_,
  );
}

onLeave(() => active.forEach((player) => finish(player)));
S.modes_.push((mode) => {
  if (mode == "active") return;
  for (const player of active) player.play_ = undefined;
  active.clear();
});

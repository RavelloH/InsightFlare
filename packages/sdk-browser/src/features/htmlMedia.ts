import { capture, live, off, S, syncMode } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type {
  MediaErrorCode,
  MediaEventName,
  MediaType,
} from "@insightflare/sdk-core/media";
import "./observation";

declare const cfg: RuntimeConfig;

type Playback = {
  key: string;
  started?: boolean;
  ended?: boolean;
  running?: boolean;
  terminalEvidence?: boolean;
  lastPosition?: number;
  lastSample?: number;
  lastPause?: number;
  seen: number;
  error?: MediaErrorCode;
};

let instances = new WeakMap<HTMLMediaElement, Playback>();
let budget: number[] = [];
let installed = false;
// Local child-list observers are installed only for already-playing marked
// elements. Never observe subtrees or retain unbounded player references.
const watched = new Map<
  HTMLMediaElement,
  {
    observer: MutationObserver;
    removed: (records: MutationRecord[]) => boolean;
  }
>();
function forget(media: HTMLMediaElement) {
  watched.get(media)?.observer.disconnect();
  watched.delete(media);
  instances.delete(media);
}
function clearPlayback() {
  for (const { observer } of watched.values()) observer.disconnect();
  watched.clear();
  instances = new WeakMap();
}
function watch(media: HTMLMediaElement) {
  if (watched.has(media)) return true;
  const parents: Node[] = [];
  for (
    let node: Node | null = media;
    node && node !== document && parents.length < 32;
    node = node.parentNode
  )
    parents.push(node);
  if (
    watched.size >= 16 ||
    parents[parents.length - 1]?.parentNode !== document
  )
    return false;
  const removed = (records: MutationRecord[]) =>
    records.some((record) =>
      Array.from(record.removedNodes).some((node) => parents.includes(node)),
    );
  const observer = new window.MutationObserver((records) => {
    if (removed(records)) forget(media);
  });
  for (const node of parents)
    observer.observe(node.parentNode!, { childList: true });
  watched.set(media, { observer, removed });
  return true;
}
const config = cfg.htmlMedia!;
const permitted = () =>
  S.mode_ === "active" &&
  !off("htmlMedia") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

function timeMs(seconds: number): number | undefined {
  const ms = Math.round(seconds * 1000);
  if (ms >= 0 && ms <= 86_400_000) return ms;
}
const privateRegion = "[data-insightflare-ignore],[data-insightflare-private]";
function report(
  name: MediaEventName,
  media: HTMLMediaElement,
  type: MediaType,
  key: string,
  facts?: Record<string, number | string>,
) {
  if (!permitted() || media.closest(privateRegion)) return;
  const now = performance.now();
  budget = budget.filter((t) => now - t < 60_000);
  if (budget.length >= 60) return;
  budget.push(now);
  const durationMs = timeMs(media.duration);
  const current =
    durationMs === undefined ? undefined : timeMs(media.currentTime);
  const positionMs =
    current !== undefined && durationMs !== undefined
      ? Math.min(current, durationMs)
      : undefined;
  const epoch = S.epoch_;
  capture(
    {
      kind: "event",
      name,
      identity: { kind: "standalone" },
      properties: {
        provider: "html5",
        mediaType: type,
        mediaKey: key,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(positionMs === undefined ? {} : { positionMs }),
        ...facts,
      },
    },
    null,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted: () =>
        live(epoch) && permitted() && !media.closest(privateRegion),
      deliveryPermitted_: () => live(epoch) && permitted(),
    },
  );
}
function resetSample(state: Playback) {
  state.lastPosition = state.lastSample = state.terminalEvidence = undefined;
}
function sample(
  media: HTMLMediaElement,
  type: MediaType,
  state: Playback,
  ending: boolean,
) {
  // No inferred progress while seeking, waiting, or offscreen.
  if (
    document.hidden ||
    !state.running ||
    media.seeking ||
    (!ending && media.paused)
  ) {
    resetSample(state);
    return;
  }
  const duration = timeMs(media.duration);
  const position = timeMs(media.currentTime);
  const now = performance.now();
  if (!duration || position === undefined) {
    resetSample(state);
    return;
  }
  const previous = state.lastPosition;
  const observed = state.lastSample;
  const current = Math.min(position, duration);
  state.lastPosition = current;
  state.lastSample = now;
  const elapsed = observed === undefined ? 0 : now - observed;
  // A long unobserved gap, discontinuity, loop or backward jump cannot
  // prove any milestone. The allowance covers clock/dispatch rounding only.
  if (
    previous === undefined ||
    elapsed <= 0 ||
    elapsed > 2_000 ||
    current <= previous ||
    media.playbackRate <= 0 ||
    current - previous > elapsed * media.playbackRate + 50
  )
    return;
  for (const milestone of config.milestones) {
    const bit = 1 << (milestone / 25);
    if (state.seen & bit) continue;
    const threshold = (duration * milestone) / 100;
    if (previous < threshold && current >= threshold) {
      if (milestone === 100) {
        state.terminalEvidence = true;
        continue;
      }
      state.seen |= bit;
      report("#media_progress", media, type, state.key, { milestone });
    }
  }
}
function handle(event: Event) {
  syncMode();
  if (!permitted()) {
    clearPlayback();
    return;
  }
  // Capture the actual target, not an iframe or a custom event bubbling from
  // another element. Media in closed shadow roots is not observed.
  const target = event.target as HTMLMediaElement | null;
  const type =
    target?.tagName === "VIDEO"
      ? "video"
      : target?.tagName === "AUDIO"
        ? "audio"
        : undefined;
  if (!target || !type) return;
  const watcher = watched.get(target);
  if (watcher?.removed(watcher.observer.takeRecords()) || !target.isConnected)
    forget(target);
  if (!target.isConnected) return;
  const key = target.getAttribute("data-insightflare-media-key");
  if (
    !key ||
    !config.mediaTypes.includes(type) ||
    !config.mediaKeys.includes(key) ||
    target.closest(privateRegion) ||
    event.type === "emptied" ||
    event.type === "loadstart"
  ) {
    forget(target);
    return;
  }
  let state = instances.get(target);
  if (
    !state ||
    state.key !== key ||
    (state.ended && event.type === "playing")
  ) {
    state = { key, seen: 0 };
    instances.set(target, state);
  }
  if (event.type === "playing") {
    if (
      target.paused ||
      target.ended ||
      target.seeking ||
      target.readyState < 2
    )
      return;
    if (!state.started) {
      // Playback must begin in view; once it has, background playback
      // still reports its own pause and end.
      if (document.hidden) return;
      if (!watch(target)) {
        forget(target);
        return;
      }
      state.started = true;
      report("#media_start", target, type, key);
    }
    state.running = true;
    resetSample(state);
    sample(target, type, state, false);
  } else if (event.type === "timeupdate") {
    if (target.readyState >= 2 || target.ended)
      sample(target, type, state, target.ended);
    else resetSample(state);
  } else if (event.type === "pause") {
    if (target.ended || target.seeking || !target.paused) return;
    state.running = false;
    resetSample(state);
    if (!state.started || !config.reportPause) return;
    const now = performance.now();
    if (state.lastPause === undefined || now - state.lastPause >= 5000) {
      state.lastPause = now;
      report("#media_pause", target, type, key);
    }
  } else if (event.type === "ended") {
    if (!state.started || state.ended || !target.ended || target.seeking)
      return;
    sample(target, type, state, true);
    if (state.terminalEvidence && config.milestones.includes(100))
      report("#media_progress", target, type, key, { milestone: 100 });
    watched.get(target)?.observer.disconnect();
    watched.delete(target);
    state.ended = true;
    state.running = false;
    report("#media_end", target, type, key);
  } else if (event.type === "error") {
    if (!target.error) return;
    const code =
      (["unknown", "aborted", "network", "decode", "unsupported"] as const)[
        target.error.code
      ] ?? "unknown";
    if (state.error === undefined) {
      state.error = code;
      report("#media_error", target, type, key, { errorCode: code });
    }
    state.running = false;
    resetSample(state);
  } else {
    // seeking, seeked, ratechange, stalled, waiting or transitions from buffer.
    // Resume sampling from a fresh independently established position.
    resetSample(state);
    if (event.type === "waiting" || event.type === "stalled")
      state.running = false;
  }
}

S.modes_.push((mode) => {
  if (mode !== "active") {
    clearPlayback();
    return;
  }
  if (!installed) {
    installed = true;
    for (const event of [
      "playing",
      "pause",
      "ended",
      "seeking",
      "seeked",
      "waiting",
      "stalled",
      "ratechange",
      "durationchange",
      "timeupdate",
      "error",
      "emptied",
      "loadstart",
    ])
      document.addEventListener(event, handle, true);
    document.addEventListener(
      "visibilitychange",
      () => {
        // Same playback, but nothing across the gap proves progress.
        for (const media of watched.keys()) {
          const state = instances.get(media);
          if (state) resetSample(state);
        }
      },
      true,
    );
  }
});

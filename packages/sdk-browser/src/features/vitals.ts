// Vitals belong to the initial document Visit and to a fresh BFCache restore
// Visit. Ordinary SPA routes do not start a new measurement.
import type {
  CollectPerformanceAnomalyV1,
  CollectPerformanceV1,
} from "@insightflare/sdk-core/collect-batch-v1";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { off, S, syncMode, type Visit, visitRecord } from "../kernel";
import { hideHooks } from "./hide";

declare const cfg: RuntimeConfig;
declare const IF_CMP: boolean;
/** The debug plugin is on: reports say which script made them, and why an
 * interaction was refused. Nothing else reads that. */
declare const IF_DEBUG: boolean;

type Entry = PerformanceEntry & {
  activationStart?: number;
  responseStart: number;
  hadRecentInput: boolean;
  interactionId?: number;
  value: number;
};

const LCP = "largest-contentful-paint";
const FCP = "first-contentful-paint";
const SHIFT = "layout-shift";
const interactionCount = () =>
  (performance as Performance & { interactionCount?: number })
    .interactionCount!;
const prerendering = () =>
  (document as Document & { prerendering?: boolean }).prerendering;

let visit: Visit | undefined;
let sampled = false;
let stopped = false;
let observer: PerformanceObserver | undefined;
let firstHidden = !IF_CMP && document.hidden && !prerendering() ? 0 : Infinity;
// The rest describes the measured Visit: begin() sets it, and nothing reads it
// without one. Comparisons with a missing number or NaN are false throughout.
let earliest: number;
let activation: number;
let responseStart: number | undefined;
let hidden: number;
let visibleSince: number;
let fresh: boolean;
let metrics: CollectPerformanceV1;
let clsSupported: boolean;
let clsStart: number;
let clsLast: number;
let clsWindow: number;
let initialInteractions: number;
let minId: number;
let maxId: number;
let interactions: { id_: number; start_: number; duration: number }[];
let inpAnomaly: CollectPerformanceAnomalyV1 | undefined;

function set(metric: keyof CollectPerformanceV1, value: number) {
  if (metrics[metric] !== value) {
    metrics[metric] = value;
    fresh = true;
  }
}

/** Shifts can be seen, so none so far means zero. */
const measureShifts = () => metrics.cls ?? set("cls", 0);

function apply(entry: Entry) {
  const { startTime: start, entryType: type, duration } = entry;
  const now = performance.now();
  if (!(start >= earliest && start <= now + 8)) return;
  if (type === "paint" || type === LCP) {
    if (start < firstHidden && (type === LCP || entry.name === FCP))
      set(type === LCP ? "lcp" : "fcp", Math.max(0, start - activation));
  } else if (start < visibleSince || start >= hidden) {
    // Interactions and shifts only count while the page can be seen.
  } else if (type === SHIFT) {
    measureShifts();
    if (entry.hadRecentInput || !(entry.value >= 0)) return;
    if (start - clsLast >= 1000 || start - clsStart >= 5000) {
      clsStart = start;
      clsWindow = 0;
    }
    clsWindow += entry.value;
    clsLast = start;
    set("cls", Math.max(metrics.cls!, clsWindow));
  } else if (!(duration >= 0 && start + duration <= now + 8)) {
    // Event Timing duration uses 8 ms quantization. Retain one timing-only
    // example per report. Never record an event name, target, input, or the
    // browser's interaction identifier.
    if (IF_DEBUG) {
      inpAnomaly ??= {
        startTimeMs: start,
        durationMs: duration, // NaN and Infinity serialize as null.
        documentAgeMs: now,
      };
      fresh = true;
    }
  } else {
    const id = entry.interactionId ?? 0;
    if (
      !Number.isSafeInteger(id) ||
      id < 0 ||
      (!id && type === "event") ||
      start + duration > hidden + 8
    )
      return;
    if (id) {
      minId = Math.min(minId, id);
      maxId = Math.max(maxId, id);
    }
    // The first-input API also covers fast input below the event threshold.
    // Match its event timing when both observers report the same input.
    const previous = interactions.find(
      (item) =>
        (id && item.id_ === id) ||
        ((!id || !item.id_) && item.start_ === start),
    );
    if (previous) {
      previous.id_ ||= id;
      previous.duration = Math.max(previous.duration, duration);
    } else interactions.push({ id_: id, start_: start, duration });
    interactions.sort((a, b) => b.duration - a.duration).splice(10);
  }
}

function stop() {
  observer?.disconnect();
  visit = observer = undefined;
}

/** Revoked, or disabled at runtime: nothing more is measured on this page. */
function halt() {
  stopped = sampled;
  stop();
}

function begin(started?: Visit | null) {
  if (
    !started ||
    S.mode_ !== "active" ||
    stopped ||
    (sampled && !started.restored_) ||
    visit === started ||
    prerendering()
  )
    return;
  sampled = true;
  if (off("vitals") || Math.random() * 100 >= cfg.vitals!) return;
  visit = started;
  fresh = true; // A sampled Visit can have five unavailable metrics.
  metrics = { ttfb: null, fcp: null, lcp: null, cls: null, inp: null };
  interactions = [];
  if (IF_DEBUG) inpAnomaly = undefined;
  clsSupported = false;
  activation = clsStart = clsWindow = maxId = 0;
  clsLast = -Infinity;
  hidden = minId = Infinity;
  try {
    // Restore and explicit-consent lifetimes may not import earlier entries.
    const newLifetime = IF_CMP || started.restored_;
    const navigation = performance.getEntriesByType("navigation")[0] as
      Entry | undefined;
    activation = navigation?.activationStart || 0;
    // Buffered prerender paint may predate activation; interactions and
    // layout shifts still require an active, visible page.
    earliest = newLifetime ? performance.now() : 0;
    visibleSince = earliest || activation;
    if (newLifetime) firstHidden = document.hidden ? earliest : Infinity;
    if (document.hidden) hidden = firstHidden;
    initialInteractions = (newLifetime && interactionCount()) || 0;
    responseStart = newLifetime ? undefined : navigation?.responseStart;

    // Without the API this throws, and the metrics stay null.
    observer = new PerformanceObserver((list) => {
      syncMode();
      if (visit !== started) return;
      if (off("vitals")) halt();
      else (list.getEntries() as Entry[]).forEach(apply);
    });
    const supported = PerformanceObserver.supportedEntryTypes;
    for (const type of [
      ...(started.restored_ ? [] : ["paint", LCP]),
      SHIFT,
      "event",
      "first-input",
    ]) {
      if (supported && !supported.includes(type)) continue;
      try {
        observer.observe({
          type,
          buffered: !newLifetime,
          durationThreshold: 40,
        } as PerformanceObserverInit);
        if (type === SHIFT && supported) {
          clsSupported = true;
          if (!document.hidden) measureShifts();
        }
      } catch {
        // A browser can support some entry types without supporting the rest.
      }
    }
  } catch {
    // No Performance Timeline: unavailable metrics stay null.
  }
}

function hideTime(timestamp?: number) {
  const now = performance.now();
  return timestamp! > 0 && timestamp! <= now ? timestamp! : now;
}

function report(end?: boolean, timestamp?: number) {
  if (!visit) return;
  if (off("vitals")) return halt();
  hidden = Math.min(hidden, hideTime(timestamp));
  firstHidden = Math.min(firstHidden, hidden);
  if (responseStart! >= 0 && responseStart! < firstHidden)
    set("ttfb", Math.max(0, responseStart! - activation));
  observer?.takeRecords().forEach(apply as (entry: PerformanceEntry) => void);
  if (interactions.length) {
    // Ignore one high-latency interaction for each 50 interactions.
    // Chromium's ID stride is a fallback for older browsers.
    const count = interactionCount();
    const seen =
      count >= 0
        ? count - initialInteractions
        : maxId && (maxId - minId) / 7 + 1;
    set(
      "inp",
      interactions[
        Math.min(Math.max(0, Math.floor(seen / 50)), interactions.length - 1)
      ].duration,
    );
  }
  if (fresh) {
    fresh = false;
    // The record is a copy without the undefined fields.
    visitRecord(visit, {
      kind: "performance",
      metrics,
      quality: {
        version: 2,
        documentAgeMs: Math.max(0, performance.now() - activation),
        ...(IF_DEBUG ? { sdkBuild: cfg.sdkBuild, inpAnomaly } : {}),
      },
    });
    if (IF_DEBUG) inpAnomaly = undefined;
  }
  if (end) stop();
}

addEventListener("visibilitychange", () => {
  if (visit && !document.hidden && hidden !== Infinity) {
    visibleSince = performance.now();
    hidden = Infinity;
    if (clsSupported) measureShifts();
  }
});
if (prerendering())
  document.addEventListener(
    "prerenderingchange",
    () => {
      if (!IF_CMP && document.hidden) firstHidden = 0;
      begin(S.visit_);
    },
    { once: true },
  );
const onVisit = S.onVisit_;
S.onVisit_ = (started) => {
  begin(started);
  onVisit?.(started);
};
S.modes_.push((mode) => {
  if (mode === "active") begin(S.visit_);
  else halt();
});
hideHooks.push((end, timestamp) => {
  // UA Client Hints can delay the initial Visit until after the first hide.
  if (!IF_CMP && !visit && firstHidden === Infinity && !prerendering())
    firstHidden = hideTime(timestamp);
  report(end, timestamp);
});
S.finishVitals_ = (timestamp, beforeLeave) => {
  if (!beforeLeave || beforeLeave === visit) report(true, timestamp);
};

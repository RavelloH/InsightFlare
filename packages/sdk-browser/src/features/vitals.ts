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

type Entry = PerformanceEntry & {
  activationStart?: number;
  responseStart: number;
  hadRecentInput: boolean;
  interactionId?: number;
  value: number;
};

const LCP = "largest-contentful-paint";
const isTime = (value: number | undefined): value is number =>
  Number.isFinite(value) && value! >= 0;
const interactionCount = () =>
  (performance as Performance & { interactionCount?: number }).interactionCount;

let visit: Visit | undefined;
let sampled = false;
let stopped = false;
let observer: PerformanceObserver | undefined;
let earliest = 0;
let activation = 0;
let responseStart: number | undefined;
let firstHidden = !IF_CMP && document.hidden && !prerendering() ? 0 : Infinity;
let hidden = Infinity;
let visibleSince = 0;
let fresh = false;
let metrics: CollectPerformanceV1;
let clsSupported = false;
let clsStart = 0;
let clsLast = -Infinity;
let clsWindow = 0;
let initialInteractions = 0;
let minId = Infinity;
let maxId = 0;
let interactions: { id: number; start: number; duration: number }[] = [];
let inpAnomaly: CollectPerformanceAnomalyV1 | undefined;

function set(metric: keyof CollectPerformanceV1, value: number | null) {
  if (metrics[metric] === value) return;
  metrics[metric] = value;
  fresh = true;
}

function applyInteraction(entry: Entry, now: number) {
  const { startTime, duration } = entry;
  // Event Timing duration uses 8 ms quantization.
  if (!isTime(duration) || startTime + duration > now + 8) {
    // Retain one timing-only example per report. Never record an event name,
    // target, input, or the browser's interaction identifier.
    inpAnomaly ??= {
      startTimeMs: startTime,
      durationMs: Number.isFinite(duration) ? duration : null,
      documentAgeMs: now,
    };
    fresh = true;
    return;
  }
  const id = entry.interactionId ?? 0;
  if (
    !Number.isSafeInteger(id) ||
    id < 0 ||
    (!id && entry.entryType === "event") ||
    startTime + duration > hidden + 8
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
      (id && item.id === id) || ((!id || !item.id) && item.start === startTime),
  );
  if (previous) {
    previous.id ||= id;
    previous.duration = Math.max(previous.duration, duration);
  } else {
    interactions.push({ id, start: startTime, duration });
  }
  interactions.sort((a, b) => b.duration - a.duration);
  if (interactions.length > 10) interactions.pop();
}

function apply(entry: Entry) {
  const start = entry.startTime;
  const now = performance.now();
  if (!isTime(start) || start < earliest || start > now + 8) return;
  const type = entry.entryType;
  if (type === "event" || type === "first-input") {
    if (start >= visibleSince && start < hidden) applyInteraction(entry, now);
  } else if (type === "layout-shift") {
    if (start < visibleSince || start >= hidden) return;
    clsSupported = true;
    if (metrics.cls === null) set("cls", 0);
    if (entry.hadRecentInput || !isTime(entry.value)) return;
    if (start - clsLast >= 1000 || start - clsStart >= 5000) {
      clsStart = start;
      clsWindow = 0;
    }
    clsWindow += entry.value;
    clsLast = start;
    set("cls", Math.max(metrics.cls!, clsWindow));
  } else if (start < firstHidden) {
    const elapsed = Math.max(0, start - activation);
    if (entry.name === "first-contentful-paint") set("fcp", elapsed);
    else if (type === LCP) set("lcp", elapsed);
  }
}

function stop() {
  observer?.disconnect();
  visit = observer = undefined;
  interactions = [];
  inpAnomaly = undefined;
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
  clsSupported = false;
  clsStart = clsWindow = maxId = 0;
  clsLast = -Infinity;
  minId = Infinity;
  responseStart = undefined;
  try {
    // Restore and explicit-consent lifetimes may not import earlier entries.
    const newLifetime = started.restored_ || IF_CMP;
    const navigation = performance.getEntriesByType("navigation")[0] as
      Entry | undefined;
    activation = navigation?.activationStart || 0;
    // Buffered prerender paint may predate activation; interactions and
    // layout shifts still require an active, visible page.
    earliest = newLifetime ? performance.now() : 0;
    visibleSince = newLifetime ? earliest : activation;
    if (newLifetime) firstHidden = document.hidden ? earliest : Infinity;
    hidden = document.hidden ? firstHidden : Infinity;
    initialInteractions = newLifetime ? (interactionCount() ?? 0) : 0;
    if (!newLifetime) responseStart = navigation?.responseStart;

    if (typeof PerformanceObserver !== "function") return;
    observer = new PerformanceObserver((list) => {
      syncMode();
      if (visit !== started) return;
      if (off("vitals")) {
        stopped = true;
        stop();
      } else (list.getEntries() as Entry[]).forEach(apply);
    });
    const types = started.restored_
      ? ["layout-shift", "event", "first-input"]
      : ["paint", LCP, "layout-shift", "event", "first-input"];
    const supported = PerformanceObserver.supportedEntryTypes;
    for (const type of types) {
      if (supported && !supported.includes(type)) continue;
      try {
        observer.observe({
          type,
          buffered: !newLifetime,
          durationThreshold: 40,
        } as PerformanceObserverInit);
        if (type === "layout-shift" && supported) {
          clsSupported = true;
          if (!document.hidden) set("cls", 0);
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
  return isTime(timestamp) && timestamp > 0 && timestamp <= now
    ? timestamp
    : now;
}

function report(end?: boolean, timestamp?: number) {
  if (visit && off("vitals")) {
    stopped = true;
    stop();
  } else if (visit) {
    hidden = Math.min(hidden, hideTime(timestamp));
    firstHidden = Math.min(firstHidden, hidden);
    if (isTime(responseStart) && responseStart < firstHidden)
      set("ttfb", Math.max(0, responseStart - activation));
    observer?.takeRecords().forEach(apply as (entry: PerformanceEntry) => void);
    if (interactions.length) {
      // Ignore one high-latency interaction for each 50 interactions.
      // Chromium's ID stride is a fallback for older browsers.
      const count = interactionCount();
      const estimated = maxId ? (maxId - minId) / 7 + 1 : 0;
      const rank = Math.floor(
        Math.max(
          interactions.length,
          isTime(count) ? count - initialInteractions : estimated,
        ) / 50,
      );
      set(
        "inp",
        interactions[Math.min(rank, interactions.length - 1)].duration,
      );
    }
    if (fresh) {
      fresh = false;
      const anomaly = inpAnomaly;
      inpAnomaly = undefined;
      visitRecord(visit, {
        kind: "performance",
        metrics,
        quality: {
          version: 2,
          ...(cfg.sdkBuild ? { sdkBuild: cfg.sdkBuild } : {}),
          documentAgeMs: Math.max(0, performance.now() - activation),
          ...(anomaly ? { inpAnomaly: anomaly } : {}),
        },
      });
    }
  }
  if (end) stop();
}

addEventListener("visibilitychange", () => {
  if (!visit || document.hidden || hidden === Infinity) return;
  visibleSince = performance.now();
  hidden = Infinity;
  if (clsSupported && metrics.cls === null) set("cls", 0);
});
function prerendering() {
  return (document as Document & { prerendering?: boolean }).prerendering;
}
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
  else {
    stopped ||= sampled;
    stop();
  }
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

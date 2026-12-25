// Web Vitals for the first Visit that is collected while active, once per
// page. Never observes while consent is pending or the feature is disabled
// at runtime; stops for good on revoke or runtime disable, discarding what
// was measured.
import type { CollectPerformanceV1 } from "@insightflare/sdk-core/collect-batch-v1";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { off, S, syncMode, type Visit, visitRecord } from "../kernel";
import { hideHooks } from "./hide";

declare const cfg: RuntimeConfig;
/** Compiled in only for sites with an explicit consent adapter. */
declare const IF_CMP: boolean;
type Entry = PerformanceEntry & {
  responseStart: number;
  hadRecentInput: boolean;
  value: number;
};

let visit: Visit | undefined;
let sampled: unknown;
let observer: PerformanceObserver | undefined;
let earliest: number | undefined;
/** a measurement arrived since the last report */
let fresh: unknown;
const metrics: Record<keyof CollectPerformanceV1, number | null> = {
  ttfb: null,
  fcp: null,
  lcp: null,
  cls: null,
  inp: null,
};
// A missing value becomes NaN, which serializes as null (not measured).
const set = (metric: keyof CollectPerformanceV1, value?: number) => {
  fresh = 1;
  metrics[metric] = +value!;
};
const LCP = "largest-contentful-paint";
const apply = (entry: Entry) => {
  if (IF_CMP && earliest !== undefined && !(entry.startTime >= earliest))
    return;
  const type = entry.entryType;
  if (entry.name == "first-contentful-paint") set("fcp", entry.startTime);
  else if (type == LCP) set("lcp", entry.startTime);
  else if (type == "event") set("inp", Math.max(metrics.inp!, entry.duration));
  else if (type == "layout-shift" && !entry.hadRecentInput)
    set("cls", metrics.cls! + entry.value);
};
const stop = () => {
  observer?.disconnect();
  visit = observer = undefined;
};
const begin = (started?: Visit | null) => {
  if (sampled || !started || S.mode_ != "active") return;
  sampled = 1;
  if (off("vitals") || Math.random() * 100 >= cfg.vitals!) return;
  visit = started;
  try {
    // Explicit consent must not import measurements from before it was granted.
    if (IF_CMP) earliest = performance.now();
    else
      set(
        "ttfb",
        (performance.getEntriesByType("navigation")[0] as Entry)?.responseStart,
      );
    // A callback while disabled at runtime ends measuring for this page.
    observer = new PerformanceObserver((list) => {
      syncMode();
      if (!visit) return;
      if (off("vitals")) stop();
      else (list.getEntries() as Entry[]).forEach(apply);
    });
    // Unsupported entry types are ignored by the browser and stay null.
    for (const type of ["paint", LCP, "layout-shift", "event"])
      observer.observe({
        type,
        buffered: !IF_CMP,
        durationThreshold: 40,
      } as PerformanceObserverInit);
  } catch {
    // No Performance Timeline: unmeasured metrics stay null.
  }
};
/** Send the snapshot if something was measured since the last one; `end`
 * stops measuring for good. */
const report = (end?: unknown) => {
  if (visit && off("vitals")) stop();
  else if (visit) {
    // Short-circuits when the browser has no PerformanceObserver.
    observer?.takeRecords().forEach(apply as (entry: PerformanceEntry) => void);
    // capture() takes its own deep copy of the metrics.
    if (fresh)
      ((fresh = 0), visitRecord(visit, { kind: "performance", metrics }));
  }
  if (end) stop();
};
const onVisit = S.onVisit_;
S.onVisit_ = (started) => {
  begin(started);
  onVisit?.(started);
};
// Deferred consent measures the already open Visit once it is granted;
// nothing measured before a revocation is sent afterwards.
S.modes_.push((mode) => (mode == "active" ? begin(S.visit_) : stop()));
hideHooks.push(report);
S.finishVitals_ = () => report(1);

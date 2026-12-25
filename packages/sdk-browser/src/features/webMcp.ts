import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { allowed, api, off, S, settle } from "../kernel";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "webMcp";
const pending = new Set<number>();
let starts: number[] = [];

// The site calls this around its own tool. What goes in and comes out of the
// tool is never passed on.
api.beginWebMcpCall = (toolKey) => {
  settle();
  const { toolKeys, maxConcurrent, maxPerMinute, recordErrors } = cfg.webMcp!;
  if (
    !allowed() ||
    off(FEATURE) ||
    !toolKeys.includes(toolKey) ||
    pending.size >= maxConcurrent
  )
    return;
  const start = performance.now();
  starts = starts.filter((time) => start - time < 60000);
  if (starts.length >= maxPerMinute) return;
  starts.push(start);
  const visit = S.visit_ ?? null;
  // No answer does not mean that the tool failed: only free its place.
  const timer = window.setTimeout(() => pending.delete(timer), 300000);
  pending.add(timer);
  return (outcome, errorCode) => {
    clearTimeout(timer);
    return (
      pending.delete(timer) &&
      ["success", "failure", "cancelled", "unknown"].includes(outcome) &&
      record(
        FEATURE,
        "#webmcp_call",
        {
          toolKey,
          outcome,
          invocation: "app_adapter",
          durationMs: Math.max(0, Math.round(performance.now() - start)),
          errorCode:
            recordErrors &&
            outcome === "failure" &&
            [
              "validation",
              "permission",
              "timeout",
              "execution",
              "unknown",
            ].includes(errorCode!)
              ? errorCode
              : undefined,
        },
        visit,
      )
    );
  };
};

S.modes_.push((mode) => {
  if (mode == "active") return;
  pending.forEach(clearTimeout);
  pending.clear();
  starts = [];
});

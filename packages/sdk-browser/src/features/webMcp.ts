import "./observation";
import { api, capture, live, off, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";

declare const cfg: RuntimeConfig;

const pendingCalls = new Set<number>();
let starts: number[] = [];
const permitted = () =>
  S.mode_ === "active" &&
  !off("webMcp") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

// The application calls this at its own execute boundary. No discovery,
// interception, callbacks receiving arbitrary input, or access to modelContext.
api.beginWebMcpCall = (toolKey) => {
  settle();
  const config = cfg.webMcp;
  if (
    !config ||
    !permitted() ||
    !config.toolKeys.includes(toolKey) ||
    pendingCalls.size >= config.maxConcurrent
  )
    return;
  const start = performance.now();
  starts = starts.filter((t) => start - t < 60_000);
  if (starts.length >= config.maxPerMinute) return;
  starts.push(start);
  const epoch = S.epoch_;
  // Missing completion does not imply the tool failed. Release the slot and
  // ignore late callbacks. The application can report a known timeout itself.
  const timer = window.setTimeout(() => pendingCalls.delete(timer), 300_000);
  pendingCalls.add(timer);
  return (outcome, errorCode) => {
    if (!pendingCalls.delete(timer)) return false;
    window.clearTimeout(timer);
    if (
      !live(epoch) ||
      !permitted() ||
      !["success", "failure", "cancelled", "unknown"].includes(outcome)
    )
      return false;
    const durationMs = Math.round(performance.now() - start);
    return !!capture(
      {
        kind: "event",
        name: "#webmcp_call",
        identity: { kind: "standalone" },
        properties: {
          toolKey,
          outcome,
          invocation: "app_adapter",
          ...(durationMs >= 0 && durationMs <= 86_400_000
            ? { durationMs }
            : {}),
          ...(config.recordErrors &&
          outcome === "failure" &&
          errorCode &&
          [
            "validation",
            "permission",
            "timeout",
            "execution",
            "unknown",
          ].includes(errorCode)
            ? { errorCode }
            : {}),
        },
      },
      null,
      Date.now(),
      {
        context: {
          hostname: location.hostname,
          pathname: "/__insightflare_path_withheld__",
        },
        permitted: () => live(epoch) && permitted(),
      },
    );
  };
};

S.modes_.push((mode) => {
  if (mode === "active") return;
  for (const timer of pendingCalls) window.clearTimeout(timer);
  pendingCalls.clear();
  starts = [];
});

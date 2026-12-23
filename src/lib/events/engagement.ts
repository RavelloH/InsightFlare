export const ENGAGEMENT_EVENT_NAME = "#engagement";
export const ENGAGEMENT_EVENT_ID = -130;
export interface EngagementConfig {
  idleTimeoutMs: number;
  initialActivity: "require_activity" | "grace";
  signals: Array<"pointer" | "keyboard">;
  maxSegmentsPerView: number;
  minSegmentMs: number;
}
export const DEFAULT_ENGAGEMENT: EngagementConfig = {
  idleTimeoutMs: 30000,
  initialActivity: "require_activity",
  signals: ["pointer", "keyboard"],
  maxSegmentsPerView: 8,
  minSegmentMs: 1000,
};
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export function validEngagementConfig(v: unknown): v is EngagementConfig {
  return (
    object(v) &&
    Object.keys(v).length === 5 &&
    integer(v.idleTimeoutMs, 5000, 120000) &&
    ["require_activity", "grace"].some((x) => x === v.initialActivity) &&
    Array.isArray(v.signals) &&
    v.signals.length >= 1 &&
    v.signals.length <= 2 &&
    Array.from(v.signals).every((x) => x === "pointer" || x === "keyboard") &&
    new Set(v.signals).size === v.signals.length &&
    integer(v.maxSegmentsPerView, 1, 20) &&
    integer(v.minSegmentMs, 100, 30000)
  );
}
export function engagementProperties(p: Record<string, unknown>) {
  return (
    Object.keys(p).every((k) =>
      ["activeMs", "visibleMs", "idleMs", "endReason", "method"].includes(k),
    ) &&
    integer(p.visibleMs, 1, 86400000) &&
    integer(p.activeMs, 1, p.visibleMs) &&
    p.method === "activity_timeout" &&
    ["hidden", "route", "leave", "manual"].some((x) => x === p.endReason) &&
    (!Object.prototype.hasOwnProperty.call(p, "idleMs") ||
      p.idleMs === p.visibleMs - p.activeMs)
  );
}
export function acceptsEngagement(
  config: EngagementConfig | false | undefined,
  p: unknown,
) {
  return (
    !!config &&
    object(p) &&
    engagementProperties(p) &&
    typeof p.visibleMs === "number" &&
    p.visibleMs >= config.minSegmentMs
  );
}

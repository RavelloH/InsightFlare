export const ENGAGEMENT_EVENT_NAME = "#engagement";

export const ENGAGEMENT_EVENT_ID = -130;

export const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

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

/**
 * #webmcp_call tracks an explicitly instrumented, application-owned handler.
 * Never accept arbitrary result, input, exception, principal or URL fields.
 */
export const WEBMCP_EVENT_NAME = "#webmcp_call";

export const WEBMCP_EVENT_ID = -109;

export const WEBMCP_WITHHELD_PATH = "/__insightflare_path_withheld__";

export function safeToolKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value) &&
    !/\s/.test(value) &&
    !["constructor", "prototype"].includes(value)
  );
}

export function bounded(n: unknown, min: number, max: number): n is number {
  return (
    typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max
  );
}

export function webMcpProperties(p: Record<string, unknown>): boolean {
  return (
    Object.keys(p).every((k) =>
      ["toolKey", "outcome", "durationMs", "errorCode", "invocation"].includes(
        k,
      ),
    ) &&
    ["toolKey", "outcome", "invocation"].every((k) =>
      Object.prototype.hasOwnProperty.call(p, k),
    ) &&
    safeToolKey(p.toolKey) &&
    ["success", "failure", "cancelled", "unknown"].some(
      (v) => v === p.outcome,
    ) &&
    (p.invocation === "app_adapter" || p.invocation === "webmcp") &&
    (!Object.prototype.hasOwnProperty.call(p, "durationMs") ||
      bounded(p.durationMs, 0, 86_400_000)) &&
    (!Object.prototype.hasOwnProperty.call(p, "errorCode") ||
      (p.outcome === "failure" &&
        ["validation", "permission", "timeout", "execution", "unknown"].some(
          (v) => v === p.errorCode,
        )))
  );
}

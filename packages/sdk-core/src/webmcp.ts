/** Calls of tools that a site offers to agents. Never what went in, what came
 * out or who asked. */
import { duration, matches, oneOf } from "./event-fields";
import type { SystemEventDefinition } from "./registry";

export const WEBMCP_CALL = "#webmcp_call";

export const isToolKey = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value) &&
  !["constructor", "prototype"].includes(value);

export const webMcpDefinition = {
  name: WEBMCP_CALL,
  id: -109,
  kind: "observation",
  allowedSources: ["browser"],
  browserProducers: ["webMcp"],
  schemaVersion: 1,
  automatic: true,
  fields: {
    // One of the names in the site's settings.
    toolKey: "fact",
    outcome: "fact",
    invocation: "fact",
    durationMs: "fact",
    errorCode: "fact",
  },
  validate: (p: Record<string, unknown>) =>
    matches(
      p,
      {
        toolKey: isToolKey,
        outcome: oneOf(["success", "failure", "cancelled", "unknown"]),
        invocation: oneOf(["app_adapter", "webmcp"]),
      },
      {
        durationMs: duration,
        errorCode: oneOf([
          "validation",
          "permission",
          "timeout",
          "execution",
          "unknown",
        ]),
      },
    ) &&
    (p.errorCode === undefined || p.outcome === "failure"),
} as const satisfies SystemEventDefinition;

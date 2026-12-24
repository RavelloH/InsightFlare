import { parseAttributionConversion } from "@/lib/attribution/report";

/**
 * Session paths: the pages and events of each session, in order, from a start
 * on or up to an end. Only what happened in the period counts, and a step that
 * repeats the one before it is not a new step.
 */

export const SESSION_PATH_NODES = ["pages", "events", "both"] as const;
export type SessionPathNodes = (typeof SESSION_PATH_NODES)[number];

/** From the first step on, or back from the last one. */
export const SESSION_PATH_DIRECTIONS = ["forward", "backward"] as const;
export type SessionPathDirection = (typeof SESSION_PATH_DIRECTIONS)[number];

export const SESSION_PATH_STEPS = [3, 5, 7] as const;
export type SessionPathSteps = (typeof SESSION_PATH_STEPS)[number];
export const DEFAULT_SESSION_PATH_STEPS: SessionPathSteps = 5;

/** How many pages and events a step names. The others are added up. */
export const SESSION_PATH_NODE_LIMIT = 8;

/** Recorded without an action of the visitor. They would fill most paths, so
 * they only count if a path starts or ends with them. */
export const PASSIVE_EVENT_KEYS = [
  "system:#engagement",
  "system:#element_impression",
  "system:#media_progress",
  "system:#network_change",
] as const;

export interface SessionPathOptions {
  readonly nodes: SessionPathNodes;
  readonly direction: SessionPathDirection;
  /**
   * The step that paths start or end with, at its first occurrence in the
   * session: `page:/path` or `event:<event key>`. Null for the first or last
   * step of every session.
   */
  readonly anchor: string | null;
  readonly steps: SessionPathSteps;
  /** Numbers and UUIDs in addresses count as the same page. */
  readonly mergeIds: boolean;
}

/** Added up from the pages and events that a step does not name. */
export const OTHER_NODE = "";

/** Sessions that went from one step to the next one. */
export interface SessionPathFlow {
  /** Counted from the anchor, which is 1. */
  readonly step: number;
  /** As in `SessionPathOptions.anchor`, or `OTHER_NODE`. */
  readonly source: string;
  /** One step further from the anchor; null if there is none. */
  readonly target: string | null;
  readonly sessions: number;
}

export interface SessionPath {
  /** In the order in which they happened. */
  readonly steps: readonly string[];
  /** The session has more steps, further from the anchor. */
  readonly more: boolean;
  readonly sessions: number;
}

export interface SessionPathReport {
  /** All sessions that the filter selects. */
  readonly total: number;
  /** Sessions with a path; the other numbers are about these. */
  readonly sessions: number;
  /** Steps per session, including those beyond the shown ones. */
  readonly averageSteps: number | null;
  /** Sessions with nothing but the anchor. */
  readonly single: number;
  /** From all paths, not only the listed ones. */
  readonly flows: readonly SessionPathFlow[];
  /** Most sessions first. */
  readonly paths: readonly SessionPath[];
  /** The paths that did not fit, added up. */
  readonly other: { readonly paths: number; readonly sessions: number } | null;
}

/** Null if paths cannot start or end with this. */
export function parseSessionPathAnchor(value: string) {
  const parsed = parseAttributionConversion(value);
  return parsed?.kind === "page" || parsed?.kind === "event" ? parsed : null;
}

const ID_SEGMENT =
  /^(?:\d+|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;

/** Replaces the numbers and UUIDs of an address: `/orders/:id`. The query has
 * the same rule in SQL. */
export const mergePathIds = (pathname: string) =>
  pathname
    .split("/")
    .map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment))
    .join("/");

/** The anchor as it is among the steps. */
export const normalizeSessionPathAnchor = (
  anchor: string,
  mergeIds: boolean,
) =>
  mergeIds && anchor.startsWith("page:")
    ? `page:${mergePathIds(anchor.slice("page:".length))}`
    : anchor;

/** The parameters of a request. */
export const sessionPathParams = ({
  nodes,
  direction,
  anchor,
  steps,
  mergeIds,
}: SessionPathOptions): Record<string, string> => ({
  nodes,
  direction,
  steps: String(steps),
  ...(anchor === null ? {} : { anchor }),
  ...(mergeIds ? {} : { ids: "keep" }),
});

/** Reads the parameters, or says what is wrong with them. */
export function readSessionPathOptions(
  read: (name: string) => string | null,
): SessionPathOptions | string {
  const nodes = SESSION_PATH_NODES.find(
    (item) => item === (read("nodes") ?? "pages"),
  );
  if (!nodes) return "Invalid nodes";
  const direction = SESSION_PATH_DIRECTIONS.find(
    (item) => item === (read("direction") ?? "forward"),
  );
  if (!direction) return "Invalid direction";
  const steps = SESSION_PATH_STEPS.find(
    (item) =>
      String(item) === (read("steps") ?? String(DEFAULT_SESSION_PATH_STEPS)),
  );
  if (!steps) return "Invalid steps";
  const anchor = read("anchor");
  if (anchor !== null && !parseSessionPathAnchor(anchor))
    return "Invalid anchor";
  const ids = read("ids");
  if (ids !== null && ids !== "keep") return "Invalid ids";
  return { nodes, direction, steps, anchor, mergeIds: ids === null };
}

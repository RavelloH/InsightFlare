import { parseAttributionConversion } from "@/lib/attribution/report";

/**
 * Session paths: the pages and events of each session, in order, from a start
 * to an end. Only what happened in the period counts, and a step that
 * repeats the one before it is not a new step.
 */

export const SESSION_PATH_NODES = ["pages", "events", "both"] as const;
export type SessionPathNodes = (typeof SESSION_PATH_NODES)[number];

/** Whether steps are counted from the start or back from the end. If a path is
 * too long to show, it is cut at the other side. */
export const SESSION_PATH_DIRECTIONS = ["forward", "backward"] as const;
export type SessionPathDirection = (typeof SESSION_PATH_DIRECTIONS)[number];

export const SESSION_PATH_STEPS = [3, 5, 7] as const;
export type SessionPathSteps = (typeof SESSION_PATH_STEPS)[number];
export const DEFAULT_SESSION_PATH_STEPS: SessionPathSteps = 5;

/** How many pages and events a step names. The others are added up. */
export const SESSION_PATH_NODE_LIMIT = 8;

/** How many pages and events can be left out. */
export const SESSION_PATH_EXCLUDE_LIMIT = 20;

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
   * Where paths start, at its first occurrence in the session: `page:/path` or
   * `event:<event key>`. Null for the first step of every session.
   */
  readonly start: string | null;
  /** Where they end, at its first occurrence after the start. Null for the last
   * step of every session. Sessions without it have no path. */
  readonly end: string | null;
  readonly steps: SessionPathSteps;
  /** Numbers and UUIDs in addresses count as the same page. */
  readonly mergeIds: boolean;
  /** Pages and events, as in `start`, that are no steps. What is before and
   * after them follows each other. They can still start or end a path. */
  readonly exclude: readonly string[];
  /** Only sessions at all of these places, at most one for each step. */
  readonly through: readonly SessionPathPosition[];
}

/** Added up from the pages and events that a step does not name. */
export const OTHER_NODE = "";

/** Steps that do not fit between the shown ones and the last one. */
export const MORE_STEPS = "more";

/**
 * The page or event that every path reaches at the side where steps do not
 * count from; null if none is chosen. It is always the last step, however long
 * the path is, so flows leave it out.
 */
export const sessionPathTarget = ({
  direction,
  start,
  end,
}: Pick<SessionPathOptions, "direction" | "start" | "end">) =>
  direction === "forward" ? end : start;

/** Sessions that went from one step to the next one. */
export interface SessionPathFlow {
  /** Counted from 1, in the direction of the report. */
  readonly step: number;
  /** As in `SessionPathOptions.start`, or `OTHER_NODE`. */
  readonly source: string;
  /** The next step in this direction, or `MORE_STEPS` before the target of the
   * report. Null if the target or nothing comes next. */
  readonly target: string | null;
  readonly sessions: number;
}

export interface SessionPath {
  /** In the order in which they happened. */
  readonly steps: readonly string[];
  /** The path has more steps than it shows. They come before the target, or
   * after the last step if there is none. */
  readonly more: boolean;
  readonly sessions: number;
}

export interface SessionPathReport {
  /** All sessions that the filter selects. */
  readonly total: number;
  /** Sessions with the start, whatever comes after it; all sessions if none is
   * chosen. */
  readonly started: number;
  /** Sessions with a path; the other numbers are about these. */
  readonly sessions: number;
  /** Steps per session, including those beyond the shown ones. */
  readonly averageSteps: number | null;
  /** Sessions with a single step. */
  readonly single: number;
  /** Sessions with two steps, so nothing between the start and the end. */
  readonly direct: number;
  /** From all paths, not only the listed ones. Paths that only consist of the
   * target have none. */
  readonly flows: readonly SessionPathFlow[];
  /** Most sessions first. */
  readonly paths: readonly SessionPath[];
  /** The paths that did not fit, added up. */
  readonly other: { readonly paths: number; readonly sessions: number } | null;
}

/** The sessions of one place in the report. */
export interface SessionPathPosition {
  /** Counted from 1, in the direction of the report. */
  readonly step: number;
  /** What this step is, as in `SessionPathOptions.start`. Null for the paths
   * that are over before it. */
  readonly node: string | null;
}

/** The parameters of a request for these sessions, next to those of the
 * report. No position stands for all sessions with a path. */
export const sessionPathPositionParams = (
  position: SessionPathPosition | null,
): Record<string, string> =>
  position === null
    ? {}
    : {
        analysisStep: String(position.step),
        ...(position.node === null ? {} : { analysisNode: position.node }),
      };

/** Reads the position, or says what is wrong with it. */
export function readSessionPathPosition(
  read: (name: string) => string | null,
  { steps, mergeIds }: Pick<SessionPathOptions, "steps" | "mergeIds">,
): SessionPathPosition | string | null {
  const node = read("analysisNode");
  const value = read("analysisStep");
  if (value === null) return node === null ? null : "Invalid step";
  return (
    parsePosition(Number(value), node, { steps, mergeIds }) ?? "Invalid step"
  );
}

function parsePosition(
  step: unknown,
  node: unknown,
  { steps, mergeIds }: Pick<SessionPathOptions, "steps" | "mergeIds">,
): SessionPathPosition | null {
  if (
    typeof step !== "number" ||
    !Number.isInteger(step) ||
    step < 1 ||
    step > steps
  )
    return null;
  // Every path has a first step.
  if (node === null) return step === 1 ? null : { step, node };
  return typeof node === "string" && parseSessionPathAnchor(node)
    ? { step, node: normalizeSessionPathAnchor(node, mergeIds) }
    : null;
}

function parseList(value: string | null): unknown[] | null {
  if (value === null) return [];
  try {
    const list: unknown = JSON.parse(value);
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** Reads `exclude`: a JSON list. Null if it is not valid. */
export function parseExcludedNodes(
  value: string | null,
  mergeIds: boolean,
): readonly string[] | null {
  const nodes = parseList(value)?.map((node) =>
    typeof node === "string" && parseSessionPathAnchor(node)
      ? normalizeSessionPathAnchor(node, mergeIds)!
      : null,
  );
  if (!nodes || nodes.length > SESSION_PATH_EXCLUDE_LIMIT) return null;
  return nodes.includes(null) ? null : [...new Set(nodes as readonly string[])];
}

/** Reads `through`: a JSON list of `[step, node]`. Null if it is not valid. */
export function parsePathsThrough(
  value: string | null,
  options: Pick<SessionPathOptions, "steps" | "mergeIds">,
): readonly SessionPathPosition[] | null {
  const positions = parseList(value)?.map((item) =>
    Array.isArray(item) && item.length === 2
      ? parsePosition(item[0], item[1], options)
      : null,
  );
  if (!positions || positions.includes(null)) return null;
  const valid = positions as SessionPathPosition[];
  return new Set(valid.map(({ step }) => step)).size === valid.length
    ? valid.sort((a, b) => a.step - b.step)
    : null;
}

export const formatPathsThrough = (positions: readonly SessionPathPosition[]) =>
  JSON.stringify(positions.map(({ step, node }) => [step, node]));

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

/** Whether an address stands for several ones, so it only exists merged. */
export const isMergedAnchor = (anchor: string | null) =>
  anchor !== null &&
  anchor.startsWith("page:") &&
  anchor.split("/").includes(":id");

/** A start or end as it is among the steps. */
export const normalizeSessionPathAnchor = (
  anchor: string | null,
  mergeIds: boolean,
) =>
  mergeIds && anchor?.startsWith("page:")
    ? `page:${mergePathIds(anchor.slice("page:".length))}`
    : anchor;

/** The parameters of a request. */
export const sessionPathParams = ({
  nodes,
  direction,
  start,
  end,
  steps,
  mergeIds,
  exclude,
  through,
}: SessionPathOptions): Record<string, string> => ({
  nodes,
  direction,
  steps: String(steps),
  ...(start === null ? {} : { start }),
  ...(end === null ? {} : { end }),
  ...(mergeIds ? {} : { ids: "keep" }),
  ...(exclude.length ? { exclude: JSON.stringify(exclude) } : {}),
  ...(through.length ? { through: formatPathsThrough(through) } : {}),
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
  const start = read("start");
  if (start !== null && !parseSessionPathAnchor(start)) return "Invalid start";
  const end = read("end");
  if (end !== null && !parseSessionPathAnchor(end)) return "Invalid end";
  const ids = read("ids");
  if (ids !== null && ids !== "keep") return "Invalid ids";
  const mergeIds = ids === null;
  const exclude = parseExcludedNodes(read("exclude"), mergeIds);
  if (!exclude) return "Invalid exclude";
  const through = parsePathsThrough(read("through"), { steps, mergeIds });
  if (!through) return "Invalid through";
  return { nodes, direction, steps, start, end, mergeIds, exclude, through };
}

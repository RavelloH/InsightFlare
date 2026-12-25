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

/** After how many directories addresses are cut off. */
export const SESSION_PATH_DIRECTORIES = [0, 1, 2] as const;
export type SessionPathDirectories = (typeof SESSION_PATH_DIRECTORIES)[number];

/** Which addresses count as the same page. */
export interface SessionPathGrouping {
  /** Those that only differ in numbers and UUIDs: `/orders/:id`. */
  readonly mergeIds: boolean;
  /** All below the same directories of this depth, 1 for `/blog/*`. Shorter
   * addresses, such as `/blog`, stay as they are. 0 for none. */
  readonly directories: SessionPathDirectories;
}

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

export interface SessionPathOptions extends SessionPathGrouping {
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
  /** Shows the sessions that do not get from the start to the end instead, up
   * to their last step. Only with an end. */
  readonly missed: boolean;
  readonly steps: SessionPathSteps;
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
  missed,
}: Pick<SessionPathOptions, "direction" | "start" | "end" | "missed">) =>
  direction === "backward" ? start : missed ? null : end;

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

/** What the sessions of a list have in common: a place in the report, or
 * exactly one of its paths. */
export type SessionPathSelection =
  SessionPathPosition | Pick<SessionPath, "steps" | "more">;

/** The parameters of a request for these sessions, next to those of the
 * report. No selection stands for all sessions with a path. */
export const sessionPathSelectionParams = (
  selection: SessionPathSelection | null,
): Record<string, string> => {
  if (selection === null) return {};
  if ("steps" in selection)
    return { analysisPath: JSON.stringify([selection.steps, selection.more]) };
  const { step, node } = selection;
  return {
    analysisStep: String(step),
    ...(node === null ? {} : { analysisNode: node }),
  };
};

/** Reads the selection, or says what is wrong with it. */
export function readSessionPathSelection(
  read: (name: string) => string | null,
  options: SessionPathGrouping & Pick<SessionPathOptions, "steps">,
): SessionPathSelection | string | null {
  const node = read("analysisNode");
  const value = read("analysisStep");
  const path = read("analysisPath");
  if (path !== null)
    return (
      (node === null && value === null ? parsePath(path, options) : null) ??
      "Invalid path"
    );
  if (value === null) return node === null ? null : "Invalid step";
  return parsePosition(Number(value), node, options) ?? "Invalid step";
}

function parsePosition(
  step: unknown,
  node: unknown,
  options: SessionPathGrouping & Pick<SessionPathOptions, "steps">,
): SessionPathPosition | null {
  if (
    typeof step !== "number" ||
    !Number.isInteger(step) ||
    step < 1 ||
    step > options.steps
  )
    return null;
  // Every path has a first step.
  if (node === null) return step === 1 ? null : { step, node };
  return typeof node === "string" && parseSessionPathAnchor(node)
    ? { step, node: normalizeSessionPathAnchor(node, options) }
    : null;
}

function parsePath(
  value: string,
  options: SessionPathGrouping & Pick<SessionPathOptions, "steps">,
): Pick<SessionPath, "steps" | "more"> | null {
  const [steps, more, ...rest] = parseList(value) ?? [];
  if (!Array.isArray(steps) || typeof more !== "boolean" || rest.length)
    return null;
  // Only a path that takes all the room has more steps than it shows.
  if (!steps.length || steps.length > options.steps) return null;
  if (more && steps.length < options.steps) return null;
  const nodes = steps.map((node: unknown) =>
    typeof node === "string" && parseSessionPathAnchor(node)
      ? normalizeSessionPathAnchor(node, options)
      : null,
  );
  return nodes.includes(null) ? null : { steps: nodes as string[], more };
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
  grouping: SessionPathGrouping,
): readonly string[] | null {
  const nodes = parseList(value)?.map((node) =>
    typeof node === "string" && parseSessionPathAnchor(node)
      ? normalizeSessionPathAnchor(node, grouping)!
      : null,
  );
  if (!nodes || nodes.length > SESSION_PATH_EXCLUDE_LIMIT) return null;
  return nodes.includes(null) ? null : [...new Set(nodes as readonly string[])];
}

/** Reads `through`: a JSON list of `[step, node]`. Null if it is not valid. */
export function parsePathsThrough(
  value: string | null,
  options: SessionPathGrouping & Pick<SessionPathOptions, "steps">,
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

/** The page that an address counts as. The query has the same rule in SQL. */
export function mergePath(
  pathname: string,
  { mergeIds, directories }: SessionPathGrouping,
) {
  const path = directories
    ? pathname.replace(new RegExp(`^((?:/[^/]*){${directories}}/)[^]+$`), "$1*")
    : pathname;
  return mergeIds ? mergePathIds(path) : path;
}

/** Whether a page can be among the steps, as `normalizeSessionPathAnchor`
 * returns it. A merged one only is with the grouping that it comes from. */
export function isAnchorOfGrouping(
  anchor: string,
  { mergeIds, directories }: SessionPathGrouping,
) {
  if (!anchor.startsWith("page:")) return true;
  const segments = anchor.split("/");
  return (
    (mergeIds || !segments.includes(":id")) &&
    (segments.at(-1) !== "*" || segments.length - 2 === directories)
  );
}

/** Whether an address has merged numbers or UUIDs. */
export const isMergedAnchor = (anchor: string | null) =>
  anchor !== null &&
  anchor.startsWith("page:") &&
  anchor.split("/").includes(":id");

/** A start or end as it is among the steps. */
export const normalizeSessionPathAnchor = (
  anchor: string | null,
  grouping: SessionPathGrouping,
) =>
  anchor?.startsWith("page:")
    ? `page:${mergePath(anchor.slice("page:".length), grouping)}`
    : anchor;

/** The parameters of a request. */
export const sessionPathParams = ({
  nodes,
  direction,
  start,
  end,
  missed,
  steps,
  mergeIds,
  directories,
  exclude,
  through,
}: SessionPathOptions): Record<string, string> => ({
  nodes,
  direction,
  steps: String(steps),
  ...(start === null ? {} : { start }),
  ...(end === null ? {} : { end }),
  ...(missed ? { missed: "1" } : {}),
  ...(mergeIds ? {} : { ids: "keep" }),
  ...(directories ? { directories: String(directories) } : {}),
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
  const missed = read("missed");
  if (missed !== null && (missed !== "1" || end === null))
    return "Invalid missed";
  const ids = read("ids");
  if (ids !== null && ids !== "keep") return "Invalid ids";
  const directories = SESSION_PATH_DIRECTORIES.find(
    (item) => String(item) === (read("directories") ?? "0"),
  );
  if (directories === undefined) return "Invalid directories";
  const grouping = { mergeIds: ids === null, directories };
  const exclude = parseExcludedNodes(read("exclude"), grouping);
  if (!exclude) return "Invalid exclude";
  const through = parsePathsThrough(read("through"), { steps, ...grouping });
  if (!through) return "Invalid through";
  return {
    nodes,
    direction,
    steps,
    start,
    end,
    missed: missed !== null,
    ...grouping,
    exclude,
    through,
  };
}

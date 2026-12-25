import {
  normalizeSessionPathAnchor,
  OTHER_NODE,
  readSessionPathSelection,
  type SessionPath,
  type SessionPathGrouping,
  type SessionPathOptions,
  type SessionPathPosition,
  type SessionPathReport,
  sessionPathSelectionParams,
  sessionPathTarget,
} from "./report";

/** Session paths as API v1 and MCP ask for them and return them. */

export type SessionPathRequest = SessionPathGrouping &
  Pick<SessionPathOptions, "nodes" | "direction" | "missed" | "steps"> & {
    readonly start?: string;
    readonly end?: string;
    readonly exclude: readonly string[];
    readonly through: readonly SessionPathPosition[];
  };

export function sessionPathOptions({
  nodes,
  direction,
  start = null as string | null,
  end = null as string | null,
  missed,
  steps,
  mergeIds,
  directories,
  exclude,
  through,
}: Omit<SessionPathRequest, "start" | "end"> & {
  readonly start?: string | null;
  readonly end?: string | null;
}): SessionPathOptions {
  const grouping = { mergeIds, directories };
  return {
    nodes,
    direction,
    start,
    end,
    missed,
    steps,
    ...grouping,
    exclude: [
      ...new Set(
        exclude.map((node) => normalizeSessionPathAnchor(node, grouping)!),
      ),
    ],
    through: through
      .map(({ step, node }) => ({
        step,
        node: normalizeSessionPathAnchor(node, grouping),
      }))
      .sort((a, b) => a.step - b.step),
  };
}

export type SessionPathSearch = SessionPathRequest & {
  readonly at?: SessionPathPosition;
  readonly path?: Pick<SessionPath, "steps" | "more">;
};

/** Which sessions to list. Null if the report cannot have such a place or path. */
export function sessionPathContext({
  at,
  path,
  ...request
}: SessionPathSearch) {
  const options = sessionPathOptions(request);
  const params = sessionPathSelectionParams(at ?? path ?? null);
  const selection = readSessionPathSelection(
    (name) => params[name] ?? null,
    options,
  );
  return typeof selection === "string"
    ? null
    : { type: "path" as const, options, selection };
}

export function projectSessionPaths(
  report: SessionPathReport,
  request: SessionPathRequest,
) {
  const options = sessionPathOptions(request);
  const target = normalizeSessionPathAnchor(
    sessionPathTarget(options),
    options,
  );
  // Pages and events have a prefix, so "other" and "more" are none of them.
  const named = (node: string) => (node === OTHER_NODE ? "other" : node);
  return {
    totalSessions: report.total,
    startedSessions: report.started,
    sessions: report.sessions,
    averageSteps: report.averageSteps,
    singleStepSessions: report.single,
    twoStepSessions: report.direct,
    paths: report.paths,
    other: report.other,
    flows: report.flows.map((flow) => ({
      step: flow.step,
      node: named(flow.source),
      // What nothing comes after is the chosen end of the paths, if there is one.
      next: flow.target === null ? target : named(flow.target),
      sessions: flow.sessions,
    })),
  };
}

import { demoBadRequest } from "@/lib/demo/realtime/envelope";
import { demoEventLinked } from "@/lib/demo/realtime/events-facts";
import { parseDemoLimit } from "@/lib/demo/realtime/filters";
import { demoSiteEvents } from "@/lib/demo/realtime/revenue";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  mergePathIds,
  MORE_STEPS,
  normalizeSessionPathAnchor,
  OTHER_NODE,
  PASSIVE_EVENT_KEYS,
  readSessionPathOptions,
  SESSION_PATH_NODE_LIMIT,
  type SessionPath,
  type SessionPathFlow,
  type SessionPathReport,
  sessionPathTarget,
} from "@/lib/session-paths/report";

const PASSIVE = new Set(PASSIVE_EVENT_KEYS.map((key) => `event:${key}`));
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Observation {
  readonly at: number;
  readonly order: number;
  readonly node: string;
}

/** Adds up equal keys, the largest sum first. */
function ranked(rows: Iterable<readonly [string, number]>) {
  const sums = new Map<string, number>();
  for (const [key, value] of rows) sums.set(key, (sums.get(key) ?? 0) + value);
  return [...sums].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]));
}

/** `paths` have their steps in the direction of the report. */
function flowsOf(
  all: readonly SessionPath[],
  length: number,
  target: string | null,
) {
  // The target is always the last step.
  const paths =
    target === null
      ? all
      : all.map((path) => ({ ...path, steps: path.steps.slice(0, -1) }));
  const named = Array.from(
    { length },
    (_, index) =>
      new Set(
        ranked(
          paths.flatMap(({ steps, sessions }) =>
            index < steps.length ? [[steps[index]!, sessions] as const] : [],
          ),
        )
          .slice(0, SESSION_PATH_NODE_LIMIT)
          .map(([node]) => node),
      ),
  );
  const nodeAt = (steps: readonly string[], index: number) => {
    const node = steps[index];
    if (node === undefined) return null;
    return named[index]!.has(node) ? node : OTHER_NODE;
  };
  return ranked(
    paths.flatMap(({ steps, more, sessions }) =>
      steps
        .slice(0, length - 1)
        .map(
          (_, index) =>
            [
              JSON.stringify([
                index + 1,
                nodeAt(steps, index),
                target !== null && more && index === length - 2
                  ? MORE_STEPS
                  : nodeAt(steps, index + 1),
              ]),
              sessions,
            ] as const,
        ),
    ),
  )
    .map(([key, sessions]): SessionPathFlow => {
      const [step, source, target] = JSON.parse(key) as [
        number,
        string,
        string | null,
      ];
      return { step, source, target, sessions };
    })
    .sort((a, b) => a.step - b.step || b.sessions - a.sessions);
}

export function generateDemoSessionPaths(
  siteId: string,
  params: Record<string, string | number>,
) {
  const options = readSessionPathOptions((name) =>
    params[name] === undefined ? null : String(params[name]),
  );
  if (typeof options === "string") return demoBadRequest(options);
  const source = demoSiteEvents(siteId, params);
  if (!source) return demoBadRequest("Invalid time window");
  const { nodes, steps: length, mergeIds } = options;
  const backward = options.direction === "backward";
  const start = normalizeSessionPathAnchor(options.start, mergeIds);
  const end = normalizeSessionPathAnchor(options.end, mergeIds);
  const target = sessionPathTarget({
    direction: options.direction,
    start,
    end,
  });

  const sessions = new Map<string, Observation[]>();
  const add = (sessionId: string, observation: Observation) => {
    const own = sessions.get(sessionId);
    if (own) own.push(observation);
    else sessions.set(sessionId, [observation]);
  };
  for (const { sessionId, startedAt, pathname } of source.filteredVisits)
    add(sessionId, {
      at: startedAt,
      order: -1,
      node: `page:${mergeIds ? mergePathIds(pathname) : pathname}`,
    });
  for (const event of source.selected)
    if (demoEventLinked(event))
      add(event.visit.sessionId, {
        at: event.occurredAt,
        order: event.sequence,
        node: `event:${eventKey(event.eventName, Boolean(event.system))}`,
      });

  const isShown = (node: string) =>
    node.startsWith("page:")
      ? nodes !== "events"
      : nodes !== "pages" && !PASSIVE.has(node);
  let total = 0;
  let started = 0;
  const lengths: number[] = [];
  const keys: (readonly [string, number])[] = [];
  for (const observations of sessions.values()) {
    total += 1;
    const all = observations
      .sort((a, b) => a.at - b.at || a.order - b.order)
      .map(({ node }) => node)
      .filter((node) => isShown(node) || node === start || node === end);
    const first = start === null ? null : all.indexOf(start);
    if (first === -1) continue;
    started += 1;
    const last =
      end === null
        ? null
        : all.findIndex(
            (node, index) =>
              node === end && node !== all[index - 1] && index > (first ?? -1),
          );
    if (last === -1) continue;
    const steps = all
      .filter(
        (node, index) =>
          (isShown(node) || index === first || index === last) &&
          (first === null || index >= first) &&
          (last === null || index <= last),
      )
      .filter((node, index, kept) => node !== kept[index - 1]);
    if (!steps.length) continue;
    if (backward) steps.reverse();
    lengths.push(steps.length);
    keys.push([
      JSON.stringify(
        target !== null && steps.length > length
          ? [[...steps.slice(0, length - 1), target], true]
          : [steps.slice(0, length), steps.length > length],
      ),
      1,
    ]);
  }
  const paths = ranked(keys).map(([key, count]): SessionPath => {
    const [steps, more] = JSON.parse(key) as [string[], boolean];
    return { steps, more, sessions: count };
  });
  const limit = parseDemoLimit(params.limit, 200, 1, 200);
  const rest = paths.slice(limit);
  const data: SessionPathReport = {
    total,
    started,
    sessions: lengths.length,
    averageSteps: lengths.length
      ? lengths.reduce((sum, value) => sum + value, 0) / lengths.length
      : null,
    single: lengths.filter((value) => value === 1).length,
    direct: lengths.filter((value) => value === 2).length,
    flows: flowsOf(paths, length, target),
    paths: paths
      .slice(0, limit)
      .map((path) =>
        backward ? { ...path, steps: [...path.steps].reverse() } : path,
      ),
    other: rest.length
      ? {
          paths: rest.length,
          sessions: rest.reduce((sum, path) => sum + path.sessions, 0),
        }
      : null,
  };
  return { ok: true, data };
}

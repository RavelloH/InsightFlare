import { execFileSync } from "node:child_process";

import type {
  DatasetInterval,
  DatasetRow,
  DatasetTable,
  DatasetValue,
} from "../../src/lib/analytics/dataset";
import type { DashboardQueryV2 } from "../../src/lib/custom-dashboards/contract/config-v2";
import {
  demoCanvasShowcases,
  isCanvasOptionsDashboard,
  isCanvasSizeProofDashboard,
} from "../../src/lib/custom-dashboards/demo/canvas-showcases";
import {
  buildDemoCanvasEvents,
  DEMO_CANVAS_EVENT_KEY,
  DEMO_CANVAS_EVENT_SITE_ID,
  type DemoCanvasEvent,
} from "../../src/lib/demo/realtime/canvas-events";
import { buildDemoFactDataset } from "../../src/lib/demo/realtime/fact-dataset";
import { readDemoCanvasCardData } from "../../src/lib/demo/runtime/canvas-card-data";

type EventQuery = Extract<
  Extract<DashboardQueryV2, { kind: "explore" }>["definition"],
  { source: "event" }
>;
type EventField = EventQuery["dimensions"][number]["field"];
const value = (v: string | number | boolean): DatasetValue => ({
  kind: "value",
  value: v,
});
const missing = { kind: "missing" } as const;
const nil = { kind: "null" } as const;

function property(event: DemoCanvasEvent, field: EventField): DatasetValue {
  if (field.kind === "event") {
    if (field.field === "occurredAt") return value(event.occurredAt);
    if (field.field === "source") return value(event.source);
    throw Error("Unsupported raw event identity");
  }
  if (
    field.kind !== "property" ||
    !/^\/[A-Za-z][A-Za-z0-9]*$/.test(field.path)
  ) {
    throw Error("Unsupported raw fixture field");
  }
  const key = field.path.slice(1);
  if (!Object.hasOwn(event.properties, key)) return missing;
  const result = event.properties[key];
  return result == null ? nil : value(result);
}

function asNumber(cell: DatasetValue | undefined): number | undefined {
  if (
    !cell ||
    cell.kind !== "value" ||
    (typeof cell.value !== "number" && typeof cell.value !== "string")
  )
    return;
  const result = Number(cell.value);
  return Number.isFinite(result) ? result : undefined;
}

function asInterval(
  cell: DatasetValue | undefined,
): DatasetInterval | undefined {
  return cell?.kind === "value" && typeof cell.value === "object"
    ? cell.value
    : undefined;
}

function inBin(n: number, bin: DatasetInterval) {
  return (
    n >= bin.lower && (n < bin.upper || (bin.upperInclusive && n === bin.upper))
  );
}

function checkNumber(
  actual: DatasetValue | undefined,
  expected: number | undefined,
  scope: string,
) {
  if (expected === undefined) {
    if (actual?.kind !== "null")
      throw Error(scope + ": expected null from absent numeric observations");
    return;
  }
  const observed = asNumber(actual);
  if (
    observed === undefined ||
    Math.abs(observed - expected) > Math.max(1e-12, Math.abs(expected) * 1e-10)
  ) {
    throw Error(
      scope + ": expected " + expected + ", observed " + String(observed),
    );
  }
}

function numericGroup(items: readonly DemoCanvasEvent[], field: EventField) {
  return items.flatMap((item) => {
    const result = asNumber(property(item, field));
    return result === undefined ? [] : [result];
  });
}

function type7(
  sorted: readonly number[],
  probability: number,
): number | undefined {
  if (!sorted.length) return;
  const coordinate = (sorted.length - 1) * probability;
  const index = Math.floor(coordinate);
  return (
    sorted[index]! +
    (coordinate - index) *
      ((sorted[index + 1] ?? sorted[index]!) - sorted[index]!)
  );
}

/** Compare projected values with small independent loops over unaggregated fixture observations. */
function checkStatistics(
  stat: NonNullable<EventQuery["statistics"]>[number],
  row: DatasetRow,
  events: DemoCanvasEvent[],
): readonly [number, string] | undefined {
  const id = stat.id;
  const all = numericGroup(events, stat.field);
  const measure = (suffix: string, expected: number | undefined) =>
    checkNumber(row.values[id + "_" + suffix], expected, id + "_" + suffix);
  if (stat.operation === "histogram_2d") {
    const x = asInterval(row.values[id + "_bin_x"]);
    const y = asInterval(row.values[id + "_bin_y"]);
    if (!x || !y) throw Error("Missing joint bin boundaries");
    const expected = events.filter((entry) => {
      const dx = asNumber(property(entry, stat.field));
      const dy = asNumber(property(entry, stat.y));
      return (
        dx !== undefined && dy !== undefined && inBin(dx, x) && inBin(dy, y)
      );
    }).length;
    measure("frequency", expected);
    return [1, JSON.stringify([x.lower, y.lower])];
  }
  if (stat.operation === "box_summary") {
    all.sort((a, b) => a - b);
    measure("lower", all[0]);
    measure("q1", type7(all, 0.25));
    measure("median", type7(all, 0.5));
    measure("q3", type7(all, 0.75));
    measure("upper", all.at(-1));
    return [5, ""];
  }
  if (
    stat.operation === "histogram" ||
    stat.operation === "cdf" ||
    stat.operation === "density"
  ) {
    const interval = asInterval(row.values[id + "_bin"]);
    const point = asNumber(row.values[id + "_value"]);
    // The oracle only checks explicit edges; auto bins are server-picked.
    const edges = stat.edges;
    if (!edges) return undefined;
    const binIndex = interval
      ? edges.indexOf(interval.lower)
      : edges.findIndex(
          (edge, i) =>
            i < edges.length - 1 &&
            (stat.operation === "cdf"
              ? edges[i + 1] === point
              : edge + (edges[i + 1]! - edge) / 2 === point),
        );
    if (binIndex < 0 || binIndex >= edges.length - 1)
      throw Error("Unexpected histogram boundary");
    const bin = {
      lower: edges[binIndex]!,
      upper: edges[binIndex + 1]!,
      upperInclusive: binIndex === edges.length - 2,
    };
    const observed = all.filter((n) => inBin(n, bin)).length;
    if (stat.operation === "histogram") measure("frequency", observed);
    else if (stat.operation === "density")
      measure(
        "density",
        all.length
          ? observed / (all.length * (bin.upper - bin.lower))
          : undefined,
      );
    else {
      const cumulative = all.filter(
        (n) => n < bin.upper || (bin.upperInclusive && n === bin.upper),
      ).length;
      measure(
        "cumulative_ratio",
        all.length ? cumulative / all.length : undefined,
      );
    }
    return [1, String(bin.lower)];
  }
}

function checkOrdinary(
  measure: EventQuery["measures"][number],
  row: DatasetRow,
  events: DemoCanvasEvent[],
): number {
  let expected: number | undefined;
  if (measure.operation === "count") {
    if (measure.entity !== "event") return 0;
    expected = events.length;
  } else if (measure.operation === "count_distinct") {
    expected = new Set(
      events.flatMap((event) => {
        const field = property(event, measure.field);
        return field.kind === "value" ? [JSON.stringify(field.value)] : [];
      }),
    ).size;
  } else {
    const numbers = numericGroup(events, measure.field);
    if (numbers.length) {
      const sum = numbers.reduce((n, t) => n + t, 0);
      expected =
        measure.operation === "min"
          ? Math.min(...numbers)
          : measure.operation === "max"
            ? Math.max(...numbers)
            : measure.operation === "avg"
              ? sum / numbers.length
              : sum;
    }
  }
  checkNumber(row.values[measure.id], expected, measure.id);
  return 1;
}

function onlyCanvasTarget(query: EventQuery): boolean {
  const targets = query.eventTargets;
  return (
    targets?.length === 1 &&
    targets.some((target) =>
      typeof target === "string"
        ? target === DEMO_CANVAS_EVENT_KEY
        : !target.system && target.name === "analytics-model-run",
    )
  );
}

function checkEventQuery(
  query: DashboardQueryV2,
  set: DatasetTable,
  cached: Map<string, DemoCanvasEvent[]>,
): number {
  if (
    query.kind !== "explore" ||
    query.definition.source !== "event" ||
    query.definition.grain !== "event" ||
    !onlyCanvasTarget(query.definition) ||
    query.context.filterDsl?.trim() ||
    !set.metadata.window ||
    set.metadata.completeness !== "complete" ||
    set.metadata.truncated ||
    query.source.type !== "site" ||
    query.source.siteId !== DEMO_CANVAS_EVENT_SITE_ID
  )
    return 0;
  const definition = query.definition;
  const { fromMs, toMs, timeZone } = set.metadata.window;
  const temporal = definition.dimensions.some(
    ({ field }) => field.kind === "event" && field.field === "occurredAt",
  );
  if (temporal && definition.interval !== "day") return 0;
  if (
    definition.dimensions.some(
      ({ field }) =>
        field.kind !== "property" &&
        !(
          field.kind === "event" &&
          (field.field === "source" || field.field === "occurredAt")
        ),
    )
  )
    return 0;
  const key = fromMs + "/" + toMs;
  let raw = cached.get(key);
  if (!raw) {
    const visits = buildDemoFactDataset(
      DEMO_CANVAS_EVENT_SITE_ID,
      fromMs,
      toMs,
    ).visits;
    raw = buildDemoCanvasEvents(
      DEMO_CANVAS_EVENT_SITE_ID,
      visits,
      fromMs,
      toMs,
    );
    cached.set(key, raw);
  }
  const days = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const normalize = (cell: DatasetValue | undefined, field: EventField) => {
    if (
      cell?.kind === "value" &&
      field.kind === "event" &&
      field.field === "occurredAt"
    ) {
      const ms = asNumber(cell);
      if (ms === undefined) throw Error("Fixture bucket has no timestamp");
      return [cell.kind, days.format(ms)];
    }
    return cell ?? missing;
  };
  const group = (
    read: (
      dimension: EventQuery["dimensions"][number],
    ) => DatasetValue | undefined,
  ) =>
    JSON.stringify(
      definition.dimensions.map((dimension) =>
        normalize(read(dimension), dimension.field),
      ),
    );
  const expected = new Map<string, DemoCanvasEvent[]>();
  for (const event of raw) {
    const id = group(({ field }) => property(event, field));
    const rows = expected.get(id) ?? [];
    rows.push(event);
    expected.set(id, rows);
  }
  const hit = new Set<string>();
  const bins = new Set<string>();
  let assertions = 0;
  for (const row of set.rows) {
    const id = group(({ id }) => row.values[id]);
    hit.add(id);
    const matches = expected.get(id) ?? [];
    for (const measure of definition.measures) {
      // Distribution adapters repeat group columns, not arbitrary scalar measures.
      if (Object.hasOwn(row.values, measure.id))
        assertions += checkOrdinary(measure, row, matches);
    }
    for (const stat of definition.statistics ?? []) {
      const measured = checkStatistics(stat, row, matches);
      if (!measured) continue;
      const [checks, part] = measured;
      const bucketKey = JSON.stringify([id, part]);
      if (bins.has(bucketKey)) throw Error("Duplicate observed statistic bin");
      bins.add(bucketKey);
      assertions += checks;
    }
  }
  if (assertions && [...expected.keys()].some((groupId) => !hit.has(groupId))) {
    throw Error("A raw fixture group is missing from complete results");
  }
  return assertions;
}

const sha = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const ms =
  process.env.INSIGHTFLARE_P3_ORACLE_NOW_MS === undefined
    ? Date.UTC(2026, 11, 16, 19, 0)
    : Number(process.env.INSIGHTFLARE_P3_ORACLE_NOW_MS);
if (!Number.isSafeInteger(ms) || ms <= 0)
  throw Error("Use an integer epoch ms oracle clock");
const filter = new Set(process.argv.slice(2));
const rows: {
  preset: string;
  status: "passed" | "not-run" | "failed";
  checks: number;
  reason?: string;
}[] = [];
const cache = new Map<string, DemoCanvasEvent[]>();
const seenPresets = new Set<string>();
for (const board of demoCanvasShowcases()) {
  if (
    isCanvasSizeProofDashboard(board.id) ||
    isCanvasOptionsDashboard(board.id)
  )
    continue;
  for (const card of board.config.cards) {
    if (seenPresets.has(card.id)) continue;
    seenPresets.add(card.id);
    if (filter.size && !filter.has(card.id)) {
      rows.push({
        preset: card.id,
        status: "not-run",
        checks: 0,
        reason: "Outside selected sample",
      });
      continue;
    }
    let checks = 0;
    try {
      const actual = await readDemoCanvasCardData({
        config: board.config,
        card,
        nowMs: ms,
      });
      if (card.id === "text") {
        if (actual.status !== "not_applicable" || actual.queriesExecuted !== 0)
          throw Error("Text unexpectedly queried analytics");
        checks++;
      } else {
        if (actual.status !== "ok")
          throw Error("Actual Demo provider status: " + actual.status);
        for (const reading of actual.queries) {
          const query = card.queries.find(({ id }) => id === reading.queryId);
          if (
            query &&
            reading.status === "ok" &&
            reading.current.kind === "table"
          ) {
            checks += checkEventQuery(query, reading.current, cache);
          }
        }
      }
      rows.push(
        checks
          ? { preset: card.id, status: "passed", checks }
          : {
              preset: card.id,
              status: "not-run",
              checks: 0,
              reason:
                "No supported independent raw-event assertion for this provider",
            },
      );
    } catch (error) {
      rows.push({
        preset: card.id,
        status: "failed",
        checks,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
process.stdout.write(
  JSON.stringify(
    {
      candidate: sha,
      sampleNowMs: ms,
      source:
        "Independent loops over raw seeded Demo facts; not a browser or D1 authorization result",
      rows,
      summary: {
        presets: rows.length,
        verified: rows.filter(({ status }) => status === "passed").length,
        failed: rows.filter(({ status }) => status === "failed").length,
        assertions: rows.reduce((total, row) => total + row.checks, 0),
      },
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = rows.some(({ status }) => status === "failed") ? 1 : 0;

// Answers the questions of the pages from the files of observability.mjs. It is
// a process of its own, started when somebody asks, because nothing else can
// end a statement of SQLite from outside.
//
// The application names a question and its parameters and never sends SQL. Each
// file is read by itself, and what was found in them is put together here: sums
// are added, and percentiles are taken from all values, never from those of the
// single days. The answers have the names of the columns that Analytics Engine
// would give, so that the application reads both in the same way.
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import { dayOf, quoted, unpack } from "./observability-schema.mjs";

class Invalid extends Error {}

// ---------------------------------------------------------------- parameters

const finite = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Invalid("A number is missing.");
  return value;
};
const count = (value) => {
  const limit = Math.trunc(finite(value));
  if (limit < 1 || limit > 1_000) throw new Invalid("The limit is not valid.");
  return limit;
};
const oneOf = (value, values) => {
  if (!values.includes(value)) throw new Invalid("A choice is not valid.");
  return value;
};
const string = (value) => {
  if (typeof value !== "string" || value.length > 512)
    throw new Invalid("A text is not valid.");
  return value;
};

// ------------------------------------------------------------------ requests

const BLOCKED = `(flags & 128) != 0`;
const SCORED = `(flags & 8) != 0`;
// src/lib/edge/admin/observability/request-observation-model.ts: 60 seconds.
const LATENCY = `(flags & 2) != 0 AND "edgeLatencyMs" BETWEEN 0 AND 60000`;
const t = (name) => `coalesce(${quoted(name)}, '')`;
const when = (condition) => `sum(CASE WHEN ${condition} THEN 1 ELSE 0 END)`;
const counts = (names, condition) =>
  names.map(([alias, value]) => [alias, when(condition(value))]);

// Analytics Engine compares whole seconds, and the end is included.
const requestTime = ({ from, to }) => ({
  from: Math.floor(finite(from) / 1_000) * 1_000,
  to: (Math.ceil(finite(to) / 1_000) + 1) * 1_000,
});
const disposition = (source) =>
  oneOf(source, ["blocked", "included"]) === "blocked"
    ? BLOCKED
    : `NOT (${BLOCKED})`;

const CATEGORY_COUNTS = (suffix, custom) =>
  counts(
    [
      [`normal${suffix}`, "normal"],
      [`suspectedBot${suffix}`, "suspected_bot"],
      [`bot${suffix}`, "bot"],
      [`${custom}${suffix}`, "custom_block"],
    ],
    (value) => `category = '${value}'`,
  );
const LATENCY_COLUMNS = {
  sums: [
    [
      "latencyWeightedSumMs",
      `sum(CASE WHEN ${LATENCY} THEN "edgeLatencyMs" ELSE 0 END)`,
    ],
    ["latencySampleWeight", when(LATENCY)],
  ],
  values: `CASE WHEN ${LATENCY} THEN "edgeLatencyMs" END`,
  percentiles: [50, 75, 95, 99].map((p) => [`p${p}LatencyMs`, p / 100]),
};
const PLACES = {
  asOrganization: [["label", t("asOrganization")]],
  asn: [["label", "coalesce(asn, 0)"]],
  country: [["label", t("country")]],
  region: [
    ["label", t("region")],
    ["country", t("country")],
  ],
  city: [
    ["label", t("city")],
    ["country", t("country")],
    ["region", t("region")],
  ],
  colo: [["label", t("colo")]],
};
const buckets = (value, ...limits) =>
  `CASE ${limits.map(([limit, label]) => (limit ? `WHEN ${value} < ${limit} THEN '${label}'` : `ELSE '${label}'`)).join(" ")} END`;
const DIMENSIONS = {
  ...PLACES,
  reason: [["label", t("reasons")]],
  category: [["label", t("category")]],
  kind: [["label", t("kind")]],
  botScoreBucket: [
    [
      "label",
      `CASE WHEN NOT (${SCORED}) THEN '' ELSE ${buckets("botScore", [20, "1-19"], [40, "20-39"], [60, "40-59"], [80, "60-79"], [0, "80-99"])} END`,
    ],
  ],
  verifiedBotCategory: [["label", t("verifiedBotCategory")]],
  site: [["label", t("siteId")]],
  hostname: [["label", t("hostname")]],
  pathname: [["label", t("pathname")]],
  origin: [["label", t("origin")]],
  ip: [["label", t("ip")]],
  ipPrefix: [["label", t("ip")]],
  userAgent: [["label", t("userAgent")]],
  userAgentLengthBucket: [
    [
      "label",
      `CASE WHEN coalesce("userAgentLength", 0) <= 0 THEN '' ELSE ${buckets(`"userAgentLength"`, [80, "1-79"], [160, "80-159"], [256, "160-255"], [512, "256-511"], [0, "512+"])} END`,
    ],
  ],
};
const byPlace = (input, groups, limit) => ({
  dataset: "requests",
  ...requestTime(input),
  where: [disposition(input.source)],
  groups,
  sums: [
    ["count", "count(*)"],
    ["botCount", when("category = 'bot'")],
  ],
  order: ["count"],
  limit,
});

const TIMESTAMP = `strftime('%Y-%m-%d %H:%M:%S', at / 1000, 'unixepoch')`;
const REQUEST_ROW = [
  ["timestamp", TIMESTAMP],
  ["sampleWeight", "1"],
  ["siteId", t("siteId")],
  ["disposition", `CASE WHEN ${BLOCKED} THEN 'blocked' ELSE 'included' END`],
  ...[
    "kind",
    "category",
    "reasons",
    "ip",
    "userAgent",
    "origin",
    "hostname",
    "pathname",
    "country",
    "region",
    "city",
    "continent",
    "colo",
    "asOrganization",
    "verifiedBotCategory",
    "rayId",
    "traceId",
    "requestMethod",
    "httpProtocol",
    "metadataJson",
  ].map((name) => [name, t(name)]),
  ...[
    "receivedAt",
    "eventAt",
    "edgeLatencyMs",
    "asn",
    "latitude",
    "longitude",
    "botScore",
    "userAgentLength",
    "clientTcpRtt",
    "clientQuicRtt",
    "tlsClientHelloLength",
    "flags",
  ].map((name) => [name, `coalesce(${quoted(name)}, 0)`]),
  ["schemaVersion", "2"],
];
// All descending, as the cursor of a page compares them.
const NEWEST_FIRST = ["at / 1000", `"receivedAt"`, t("traceId"), t("rayId")];

const REQUESTS = {
  countByBucket: (input) => ({
    dataset: "requests",
    ...requestTime(input),
    where: [disposition(input.source)],
    bucket: ["timestampMs", input.interval, input.timeZone, 1],
    sums: [
      ["weightedRequestCount", "count(*)"],
      ["count", "count(*)"],
      ...counts(
        [
          ["pageviewCount", "pageview"],
          ["leaveCount", "leave"],
          ["visibilityCount", "visibility"],
          ["customEventCount", "custom_event"],
          ["identifyCount", "identify"],
          ["pageviews", "pageview"],
          ["customEvents", "custom_event"],
        ],
        (value) => `kind = '${value}'`,
      ),
      ...CATEGORY_COUNTS("Count", "customBlocked"),
      ["includedCount", when(`NOT (${BLOCKED})`)],
      ["blockedCount", when(BLOCKED)],
      ...(input.includeLatency ? LATENCY_COLUMNS.sums : []),
    ],
    ...(input.includeLatency
      ? {
          values: LATENCY_COLUMNS.values,
          percentiles: LATENCY_COLUMNS.percentiles,
        }
      : {}),
  }),
  sourceSummary: (input) => ({
    dataset: "requests",
    ...requestTime(input),
    where: [disposition(input.source)],
    one: true,
    sums: [
      ["total", "count(*)"],
      ...CATEGORY_COUNTS("Requests", "customBlocked"),
      ["includedRequests", when(`NOT (${BLOCKED})`)],
      ["blockedRequests", when(BLOCKED)],
      ["pageviews", when("kind = 'pageview'")],
      ["customEvents", when("kind = 'custom_event'")],
      ...(input.includeLatency === false ? [] : LATENCY_COLUMNS.sums),
    ],
    distinct: [
      ["affectedSites", t("siteId")],
      ["uniqueAsns", "coalesce(asn, 0)"],
      ["uniqueCountries", t("country")],
    ],
    ...(input.includeLatency === false
      ? {}
      : {
          values: LATENCY_COLUMNS.values,
          percentiles: LATENCY_COLUMNS.percentiles,
        }),
  }),
  mapPoints: (input) => ({
    dataset: "requests",
    ...requestTime(input),
    where: [disposition(input.source), "(flags & 4) != 0"],
    groups: [
      ["latitude", "round(latitude, 3)"],
      ["longitude", "round(longitude, 3)"],
      ["country", t("country")],
    ],
    sums: [["pointCount", "count(*)"]],
    order: ["pointCount"],
    limit: count(input.limit),
  }),
  networkDimension: (input) =>
    byPlace(
      input,
      PLACES[oneOf(input.dimension, Object.keys(PLACES))],
      input.limit === undefined ? 30 : count(input.limit),
    ),
  dimension: (input) =>
    byPlace(input, DIMENSIONS[oneOf(input.tab, Object.keys(DIMENSIONS))], 30),
  reasonSummary: (input) => ({
    dataset: "requests",
    ...requestTime(input),
    where: [BLOCKED],
    groups: [["reasons", t("reasons")]],
    sums: [["weight", "count(*)"]],
    order: ["weight"],
    limit: 100,
  }),
  asnSummary: (input) =>
    byPlace(
      { ...input, source: "blocked" },
      [
        ["asn", "coalesce(asn, 0)"],
        ["asOrganization", t("asOrganization")],
      ],
      30,
    ),
  detail: (input) => {
    const ids = [
      ["traceId", input.traceId],
      ["rayId", input.rayId],
    ].filter(([, value]) => value);
    return {
      dataset: "requests",
      from: Math.floor(finite(input.since) / 1_000) * 1_000,
      to: Infinity,
      where: [
        ids.map(([name]) => `${quoted(name)} = ?`).join(" OR ") || "FALSE",
      ],
      parameters: ids.map(([, value]) => string(value)),
      rows: REQUEST_ROW,
      sort: NEWEST_FIRST,
      limit: 1,
    };
  },
  list: (input) => {
    const { cursor } = input;
    const after = cursor
      ? [
          Math.floor(
            Date.parse(`${string(cursor.timestamp).replace(" ", "T")}Z`) /
              1_000,
          ),
          finite(cursor.receivedAt),
          string(cursor.traceId),
          string(cursor.rayId),
        ]
      : [];
    if (after.some(Number.isNaN)) throw new Invalid("The cursor is not valid.");
    return {
      dataset: "requests",
      ...requestTime(input),
      where: [
        disposition(input.source),
        `("traceId" IS NOT NULL OR "rayId" IS NOT NULL)`,
        ...(cursor
          ? [
              `(at / 1000, "receivedAt", ${t("traceId")}, ${t("rayId")}) < (?, ?, ?, ?)`,
            ]
          : []),
      ],
      parameters: after,
      rows: REQUEST_ROW,
      sort: NEWEST_FIRST,
      limit: count(input.limit),
    };
  },
};

// --------------------------------------------------------------- invocations

// Places in the flags: src/lib/edge/analytics-engine/invocation-schema-v2.ts.
const flag = (place) => `("validityCoverageFlags" >> ${place}) & 1`;
const coverage = (place) => `(("validityCoverageFlags" >> ${place}) & 3)`;
const HANDLER = `source = 'worker' AND "trigger" = 'request' AND ${flag(0)}`;
const WITH_D1 = `source = 'worker' AND "d1Statements" > 0`;
const sumOf = (condition, value) =>
  `sum(CASE WHEN ${condition} THEN ${value} ELSE 0 END)`;

const COVERED = {
  d1RowsRead: [`"d1RowsRead"`, 10, WITH_D1],
  d1SqlEngineMs: [`"d1SqlEngineMs"`, 14, WITH_D1],
  d1ApiWallMs: [`"d1ApiWallSumMs"`, 18, WITH_D1],
  doFetchWallMs: [`"doFetchWallSumMs"`, 28, `"doFetchCalls" > 0`],
  doSqlRowsRead: [`"doSqlRowsRead"`, 20, `source = 'do'`],
  write: [`"d1RowsWritten"`, 12, WITH_D1],
};
const COUNTS = [
  ["retainedSamples", "count(*)"],
  ["estimatedInvocations", "count(*)"],
];
const INVOCATION_SUMS = [
  ...COUNTS,
  ["handlerWeight", when(HANDLER)],
  ["invocationWallMs", `sum(coalesce("invocationWallMs", 0))`],
  ["workerD1Statements", sumOf("source = 'worker'", `"d1Statements"`)],
  ["doFetchCalls", `sum(coalesce("doFetchCalls", 0))`],
  ...Object.entries(COVERED).flatMap(([name, [column, place, applies]]) => [
    [`${name}Applicable`, when(applies)],
    [`${name}Complete`, when(`${applies} AND ${coverage(place)} = 2`)],
    [`${name}Partial`, when(`${applies} AND ${coverage(place)} = 1`)],
    [
      `${name}Observed`,
      sumOf(`${applies} AND ${coverage(place)} IN (1, 2)`, column),
    ],
  ]),
  ["d1Failures", sumOf("source = 'worker'", `"d1FailedStatements"`)],
  ["d1Retries", sumOf("source = 'worker'", `"d1Retries"`)],
  ["failureWeight", when(`"resultClass" = 'failure'`)],
];
const INVOCATION_AGGREGATE = {
  dataset: "invocations",
  sums: INVOCATION_SUMS,
  values: `CASE WHEN ${HANDLER} THEN "handlerWallMs" END`,
  percentiles: [50, 95, 99].map((p) => [`p${p}`, p / 100]),
};
const INVOKED = [
  ["source", "source"],
  ["trigger", `"trigger"`],
  ["routeKey", t("routeKey")],
  ["appVersion", t("appVersion")],
];
const ERROR = [
  ["resultClass", t("resultClass")],
  ["category", t("primaryErrorCategory")],
  ["code", t("primaryErrorCode")],
  ["operation", t("primaryErrorOperation")],
];
const FAILED = `("resultClass" = 'failure' OR "primaryErrorCode" IS NOT NULL)`;
const HOTSPOTS = {
  "api-hot": ["hotQueryId", "hotQueryApiWallMs", `${flag(4)} AND ${flag(9)}`],
  "sql-engine-fallback": [
    "hotQueryId",
    "hotQuerySqlEngineMs",
    `${flag(4)} AND NOT (${flag(9)}) AND ${coverage(22)} = 2`,
  ],
  scan: [
    "scanQueryId",
    "scanQueryRowsRead",
    `${flag(5)} AND ${coverage(26)} = 2`,
  ],
};
const SAMPLE_ROW = [
  ["timestampSeconds", "at / 1000"],
  ...INVOKED,
  ...ERROR,
  ["hotQueryId", t("hotQueryId")],
  ["variant", t("hotQueryVariant")],
  ["filterShape", t("hotFilterShape")],
  ["scanQueryId", t("scanQueryId")],
  ["dominantPhase", t("dominantPhase")],
  ["details", `unpack("safeDetailsJson")`],
  ["filterFamily", t("filterFamily")],
  ["sampleInterval", "1"],
  ["invocationWallMs", `coalesce("invocationWallMs", 0)`],
  ["handlerWallMs", `coalesce("handlerWallMs", 0)`],
  ["httpStatus", `coalesce("httpStatus", 0)`],
  ["flags", `coalesce("validityCoverageFlags", 0)`],
];

/** @param {object} query what parseInvocationQuery() in src/ made of the URL */
function invocations(query, more = []) {
  const where = [...more.map(([sql]) => sql)];
  const values = more.flatMap(([, ...rest]) => rest);
  for (const [column, value] of [
    ["source", query.source === "all" ? null : query.source],
    ["trigger", query.trigger],
    ["resultClass", query.resultClass],
    ["routeKey", query.routeKey],
    ["appVersion", query.appVersion],
  ]) {
    if (value === null || value === undefined) continue;
    where.push(`${quoted(column)} = ?`);
    values.push(string(value));
  }
  return {
    from: finite(query.window.effectiveFrom),
    to: finite(query.window.effectiveTo),
    where,
    parameters: values,
  };
}
const aggregated = (input, rest, more) => ({
  ...INVOCATION_AGGREGATE,
  ...invocations(input.query, more),
  ...rest,
});
const routes = (order) => (input) =>
  aggregated(input, {
    groups: INVOKED,
    order: [order],
    limit: count(input.limit),
  });
const samples = (input, more, sort, everyDay) => ({
  dataset: "invocations",
  ...invocations(input.query, more),
  rows: SAMPLE_ROW,
  sort,
  everyDay,
  limit: count(input.limit),
});
const hotspot = (kind) => (input) => {
  const [id, value, eligible] = HOTSPOTS[kind];
  return {
    dataset: "invocations",
    ...invocations(input.query, [[eligible], [`${quoted(id)} IS NOT NULL`]]),
    groups: [
      ...INVOKED,
      ["queryId", quoted(id)],
      ...(kind === "scan"
        ? []
        : [
            ["variant", t("hotQueryVariant")],
            ["filterShape", t("hotFilterShape")],
            ["filterFamily", t("filterFamily")],
          ]),
    ],
    sums: [...COUNTS, ["weightedValue", `sum(coalesce(${quoted(value)}, 0))`]],
    order: ["weightedValue"],
    limit: count(input.limit),
  };
};

const INVOCATIONS = {
  summary: (input) => aggregated(input, { one: true }),
  trend: (input) =>
    aggregated(input, {
      bucket: [
        "bucket",
        input.query.interval,
        input.query.timeZone,
        1_000,
        true,
      ],
      order: ["bucket"],
      limit: count(input.limit),
    }),
  // Points of version 1 were never written here.
  legacy: () => ({ answer: [{ retainedSamples: 0 }] }),
  routes: routes("estimatedInvocations"),
  errors: (input) => ({
    dataset: "invocations",
    ...invocations(input.query, [[FAILED]]),
    groups: [...INVOKED, ...ERROR],
    sums: COUNTS,
    order: ["estimatedInvocations"],
    limit: count(input.limit),
  }),
  samples: (input) => {
    const { sampleQueryId, sampleKind, sampleErrorCode } = input.query;
    const more = [];
    if (sampleQueryId) {
      const kinds = sampleKind
        ? [oneOf(sampleKind, Object.keys(HOTSPOTS))]
        : Object.keys(HOTSPOTS);
      const id = string(sampleQueryId);
      more.push([
        `(${kinds.map((kind) => `(${quoted(HOTSPOTS[kind][0])} = ? AND ${HOTSPOTS[kind][2]})`).join(" OR ")})`,
        ...kinds.map(() => id),
      ]);
    }
    if (sampleErrorCode)
      more.push([`"primaryErrorCode" = ?`, string(sampleErrorCode)]);
    return samples(input, more, ["at"]);
  },
  "api-hot": hotspot("api-hot"),
  "sql-engine-fallback": hotspot("sql-engine-fallback"),
  scan: hotspot("scan"),
  // For the performance report.
  overview: (input) =>
    aggregated(input, {
      groups: [["appVersion", t("appVersion")]],
      order: ["estimatedInvocations"],
      limit: count(input.limit),
    }),
  resourceRoutes: routes("d1RowsReadObserved"),
  failureRoutes: routes("failureWeight"),
  errorSamples: (input) => samples(input, [[FAILED]], ["at"]),
  slowSamples: (input) => samples(input, [], [`"invocationWallMs"`], true),
};

// ------------------------------------------------------------------- runtime

const RUNTIME = {
  /** At most `limit` steps, each with the worst value of its time. */
  series: (input) => {
    const step = Math.max(
      60_000,
      Math.ceil(
        (finite(input.to) - finite(input.from)) / count(input.limit) / 60_000,
      ) * 60_000,
    );
    const columns = (names, f) =>
      names.map((name) => [name, `${f}(${quoted(name)})`]);
    const pools = ["write", "short", "report"];
    const processes = ["workerd", "database", "observability"];
    const has = (names) =>
      `coalesce(${names.map(quoted).join(", ")}) IS NOT NULL`;
    const sum = (names) =>
      names.map((name) => `coalesce(${quoted(name)}, 0)`).join(" + ");
    const cpu = processes.map((name) => `${name}CpuMs`);
    const memory = processes.map((name) => `${name}MemoryBytes`);
    return {
      dataset: "runtime",
      from: input.from,
      to: input.to,
      groups: [["at", `at / ${step} * ${step}`]],
      sums: columns(
        [
          "intervalMs",
          "workerdCpuMs",
          "databaseCpuMs",
          "observabilityCpuMs",
          "received",
          "stored",
          "droppedOrdinary",
          "droppedErrors",
          ...pools.flatMap((pool) => [
            `${pool}Requests`,
            `${pool}WaitSumMs`,
            `${pool}RunSumMs`,
            `${pool}TimedOut`,
            `${pool}Refused`,
          ]),
        ],
        "sum",
      ),
      maxima: [
        // Of one minute each: the worst of every process may be of different
        // minutes, and a longer step would hide a short peak.
        [
          "cpuShareMax",
          `max(CASE WHEN ${has(cpu)} AND "intervalMs" > 0 THEN (${sum(cpu)}) * 1.0 / "intervalMs" / coalesce(nullif("processors", 0), 1) END)`,
        ],
        [
          "processesMemoryBytes",
          `max(CASE WHEN ${has(memory)} THEN ${sum(memory)} END)`,
        ],
        ...columns(
          [
            "memoryBytes",
            "memoryLimitBytes",
            "processors",
            "workerdMemoryBytes",
            "databaseMemoryBytes",
            "observabilityMemoryBytes",
            "databaseLoopDelayP99Ms",
            "databaseLoopDelayMaxMs",
            "mainDatabaseBytes",
            "mainWalBytes",
            "queuedRows",
            "oldestQueuedMs",
            "commitMaxMs",
            "storeBytes",
            ...pools.flatMap((pool) => [
              `${pool}QueuedMax`,
              `${pool}WaitMaxMs`,
              `${pool}RunMaxMs`,
            ]),
          ],
          "max",
        ),
      ],
      minima: columns(["volumeFreeBytes"], "min"),
      order: ["at"],
      limit: 1_000,
    };
  },
};

export const QUESTIONS = {
  requests: REQUESTS,
  invocations: INVOCATIONS,
  runtime: RUNTIME,
};

// --------------------------------------------------------------- calculation

/**
 * The value that Analytics Engine gives for quantileExactWeighted: of n values
 * in order, the one at place ceil(n * level). None is made up between two.
 */
export function percentile(sorted, level) {
  if (sorted.length === 0) return null;
  // 0.95 * 20 is 19.000000000000004 in some of these products.
  const place = Math.ceil(Number((sorted.length * level).toFixed(9)));
  return sorted[Math.max(1, place) - 1];
}

const formats = new Map();
/**
 * The start of a minute, hour, day or week (from Monday) in a time zone, as
 * src/lib/analytics/time-zone.ts has it. There, an hour that the clock shows
 * twice is one; with `apart` it stays two.
 */
export function bucketStart(at, interval, timeZone, apart = false) {
  const MINUTE = 60_000;
  const offset = (time) => {
    let format = formats.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
      formats.set(timeZone, format);
    }
    const p = Object.fromEntries(
      format.formatToParts(time).map(({ type, value }) => [type, +value]),
    );
    return (
      Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
      Math.floor(time / 1_000) * 1_000
    );
  };
  if (interval === "minute") return Math.floor(at / MINUTE) * MINUTE;
  const local = at + offset(at);
  const DAY = 1_440 * MINUTE;
  let start;
  if (interval === "hour") {
    start = Math.floor(local / (60 * MINUTE)) * 60 * MINUTE;
    if (apart) return start - offset(at);
  } else if (interval === "day") start = Math.floor(local / DAY) * DAY;
  // 1970-01-01 was a Thursday.
  else if (interval === "week")
    start = (Math.floor((Math.floor(local / DAY) + 3) / 7) * 7 - 3) * DAY;
  else throw new Invalid("The interval is not valid.");
  // See zonedTimeToUtcMs(): the clock may skip this time or show it twice.
  const first = start - offset(start);
  const second = start - offset(first);
  if (first === second || offset(second) === offset(first)) return second;
  return Math.max(first, second);
}

function collectValues(db) {
  // All values of a group in one blob, to be put together with other files'.
  db.aggregate("collect_values", {
    start: () => ({ values: new Float64Array(64), length: 0 }),
    step: (state, value) => {
      if (value === null) return state;
      if (state.length === state.values.length) {
        const larger = new Float64Array(state.length * 2);
        larger.set(state.values);
        state.values = larger;
      }
      state.values[state.length] = Number(value);
      state.length += 1;
      return state;
    },
    result: ({ values, length }) =>
      new Uint8Array(values.buffer, 0, length * 8).slice(),
  });
}

const add = (a, b) => (a === null ? b : b === null ? a : a + b);
const pick = (f) => (a, b) => (a === null ? b : b === null ? a : f(a, b));

/**
 * @param {{ file: string, day: string }[]} files of the dataset, oldest first
 * @param {(file: string, error: Error) => void} damaged
 */
export function answer(plan, files, damaged) {
  if (plan.answer) return plan.answer;
  const range = files.filter(
    ({ day }) =>
      // A row is in the file of the day on which it arrived: shortly after
      // midnight, that can be the day after its time.
      day >= dayOf(Math.max(0, plan.from)) &&
      (plan.to === Infinity || day <= dayOf(plan.to + 3_600_000)),
  );
  const where = [
    "at >= ?",
    ...(plan.to === Infinity ? [] : ["at < ?"]),
    ...(plan.where ?? []).map((condition) => `(${condition})`),
  ].join(" AND ");
  const values = [
    plan.from,
    ...(plan.to === Infinity ? [] : [plan.to]),
    ...(plan.parameters ?? []),
  ];
  return plan.rows
    ? rowsOf(plan, range, where, values, damaged)
    : groupsOf(plan, range, where, values, damaged);
}

function read(files, damaged, visit) {
  for (const { file, day } of files) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 2_000 });
      db.exec("PRAGMA cache_size = -16384; PRAGMA mmap_size = 0");
      if (visit(db, day) === false) return;
    } catch (error) {
      // Deleted since the list was made, or without a table yet.
      if (/unable to open|no such table/i.test(error.message)) continue;
      // SQLITE_CORRUPT and SQLITE_NOTADB: the other days are still good.
      if (![11, 26].includes(error.errcode & 255)) throw error;
      damaged(file, error);
    } finally {
      if (db?.isOpen) db.close();
    }
  }
}

const select = (columns) =>
  columns.map(([alias, sql]) => `${sql} AS ${quoted(alias)}`).join(", ");

function rowsOf(plan, files, where, values, damaged) {
  const rows = [];
  const keys = plan.sort.map((_, index) => `sort ${index}`);
  const sql = `SELECT ${select([
    ...plan.rows,
    ...plan.sort.map((value, index) => [keys[index], value]),
  ])} FROM ${plan.dataset} WHERE ${where} ORDER BY ${plan.sort.map((value) => `${value} DESC`).join(", ")} LIMIT ${plan.limit}`;
  let enough = null;
  read([...files].reverse(), damaged, (db, day) => {
    // By time, a day before cannot have any that belong in front. Another part
    // of the same day can.
    if (enough && day !== enough) return false;
    db.function("unpack", { deterministic: true }, unpack);
    rows.push(...db.prepare(sql).all(...values));
    if (!plan.everyDay && rows.length >= plan.limit) enough = day;
  });
  rows.sort((a, b) => {
    const key = keys.find((name) => a[name] !== b[name]);
    return key ? (a[key] < b[key] ? 1 : -1) : 0;
  });
  return rows
    .slice(0, plan.limit)
    .map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([name]) => !keys.includes(name)),
      ),
    );
}

function groupsOf(plan, files, where, values, damaged) {
  const QUARTER = 900_000;
  const slot = plan.bucket?.[1] === "minute" ? 60_000 : QUARTER;
  const groups = [
    // Every time zone changes its hours at a quarter of an hour.
    ...(plan.bucket ? [["slot", `at / ${slot}`]] : []),
    ...(plan.groups ?? []),
  ];
  const merged = [
    ...plan.sums.map(([name, sql]) => [name, sql, add]),
    ...(plan.maxima ?? []).map(([name, sql]) => [name, sql, pick(Math.max)]),
    ...(plan.minima ?? []).map(([name, sql]) => [name, sql, pick(Math.min)]),
  ];
  const sql = `SELECT ${select([
    ...groups,
    ...merged,
    ...(plan.distinct ?? []).map(([name, value]) => [
      name,
      `json_group_array(DISTINCT ${value})`,
    ]),
    ...(plan.percentiles ? [["values", `collect_values(${plan.values})`]] : []),
  ])} FROM ${plan.dataset} WHERE ${where}${groups.length ? ` GROUP BY ${groups.map((_, index) => index + 1).join(", ")}` : ""}`;

  const found = new Map();
  const starts = new Map();
  read(files, damaged, (db) => {
    collectValues(db);
    // All at once: a damaged file must not leave a part of its rows behind.
    for (const row of db.prepare(sql).all(...values)) {
      if (plan.bucket) {
        const [name, interval, timeZone, unit, apart] = plan.bucket;
        if (!starts.has(row.slot))
          starts.set(
            row.slot,
            bucketStart(row.slot * slot, interval, timeZone, apart) / unit,
          );
        row[name] = starts.get(row.slot);
      }
      const names = [
        ...(plan.bucket ? [plan.bucket[0]] : []),
        ...(plan.groups ?? []).map(([name]) => name),
      ];
      const key = JSON.stringify(names.map((name) => row[name]));
      let group = found.get(key);
      if (!group) {
        group = {
          row: Object.fromEntries(names.map((name) => [name, row[name]])),
          distinct: {},
          parts: [],
        };
        for (const [name] of merged) group.row[name] = null;
        for (const [name] of plan.distinct ?? [])
          group.distinct[name] = new Set();
        found.set(key, group);
      }
      for (const [name, , merge] of merged)
        group.row[name] = merge(group.row[name], row[name]);
      for (const [name] of plan.distinct ?? [])
        for (const value of JSON.parse(row[name]))
          group.distinct[name].add(value);
      if (row.values?.length)
        group.parts.push(
          new Float64Array(row.values.slice().buffer, 0, row.values.length / 8),
        );
    }
  });

  const results = [...found.values()].map(({ row, distinct, parts }) => {
    for (const [name, set] of Object.entries(distinct)) row[name] = set.size;
    if (plan.percentiles) {
      const all = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) {
        all.set(part, at);
        at += part.length;
      }
      all.sort();
      for (const [name, level] of plan.percentiles)
        row[name] = percentile(all, level);
    }
    // Every row is kept, so each stands for itself.
    row.maxSampleInterval = 1;
    return row;
  });
  if (plan.one) {
    const [only] = results;
    return only?.[plan.sums[0][0]] ? [only] : [];
  }
  const [order] = plan.order ?? [plan.bucket[0]];
  const ascending = !plan.order || plan.dataset === "runtime";
  results.sort((a, b) =>
    ascending ? a[order] - b[order] : b[order] - a[order],
  );
  return results.slice(0, plan.limit ?? 5_000);
}

/** @returns the plan for a question, or an error that says what is wrong */
export function planFor({ dataset, name, input }) {
  const question = Object.hasOwn(QUESTIONS, dataset ?? "")
    ? QUESTIONS[dataset]
    : {};
  if (!Object.hasOwn(question, name ?? ""))
    throw new Invalid("There is no such question.");
  try {
    return question[name](input ?? {});
  } catch (error) {
    throw error instanceof Invalid
      ? error
      : new Invalid("The parameters are not valid.");
  }
}

// ------------------------------------------------------------------- process

if (process.argv[2] === "--reader") {
  process.on("message", ({ question, directory, files }) => {
    const damaged = [];
    try {
      const plan = planFor(question);
      const rows = answer(
        plan,
        files.map(({ name, day }) => ({
          file: path.join(directory, name),
          day,
        })),
        (file) => damaged.push(path.basename(file)),
      );
      process.send({
        text: rows.map((row) => JSON.stringify(row)).join("\n"),
        damaged,
      });
    } catch (error) {
      process.send({
        error: String(error.message),
        invalid: error instanceof Invalid,
        damaged,
      });
    }
  });
  process.on("disconnect", () => process.exit(0));
  process.send("ready");
}

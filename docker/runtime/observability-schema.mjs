// What the self-hosted image keeps about its own requests and work, in place of
// Cloudflare Analytics Engine: the tables, and what a data point becomes.
//
// Names and order of the columns are those of the data points in
// src/lib/edge/analytics-engine/. A unit test compares the two.
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const DATASETS = ["requests", "invocations", "runtime"];

/** Places of a data point that are not kept: nothing is written there. */
export const RESERVED = "reserved";

export const REQUEST_BLOBS = [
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
];
export const REQUEST_DOUBLES = [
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
  ...Array(7).fill(RESERVED),
  "flags",
  "schemaVersion",
];
export const INVOCATION_BLOBS = [
  "source",
  "trigger",
  "routeGroup",
  "routeKey",
  "method",
  "resultClass",
  "outcome",
  "cache",
  "dataSource",
  "appVersion",
  "primaryErrorCategory",
  "primaryErrorCode",
  "primaryErrorOperation",
  "hotQueryId",
  "hotQueryVariant",
  "hotFilterShape",
  "scanQueryId",
  "dominantPhase",
  "safeDetailsJson",
  "filterFamily",
];
export const INVOCATION_DOUBLES = [
  "invocationWallMs",
  "handlerWallMs",
  "backgroundDrainMs",
  "d1Statements",
  "d1FailedStatements",
  "d1RowsRead",
  "d1RowsWritten",
  "d1SqlEngineMs",
  "d1ApiWallSumMs",
  "d1Retries",
  "doFetchCalls",
  "doFetchWallSumMs",
  "doSqlRowsRead",
  "hotQueryApiWallMs",
  "hotQuerySqlEngineMs",
  "hotQueryRowsRead",
  "scanQueryRowsRead",
  "httpStatus",
  "validityCoverageFlags",
  "schemaVersion",
];
/** The only version that is written today, for both kinds of data points. */
export const SCHEMA_VERSION = 2;

/**
 * One row a minute. What could not be read is NULL. Everything is a value at
 * that moment or of the time since the row before, so that a restart of one of
 * the programs needs no correction; `boot` tells the starts apart.
 */
export const RUNTIME_COLUMNS = {
  boot: "TEXT",
  // How much time the row covers.
  intervalMs: "INTEGER",
  // Of the container, if the kernel says so.
  memoryBytes: "INTEGER",
  memoryLimitBytes: "INTEGER",
  processors: "REAL",
  // Of the programs in it, each with the processes that it started.
  workerdCpuMs: "INTEGER",
  workerdMemoryBytes: "INTEGER",
  databaseCpuMs: "INTEGER",
  databaseMemoryBytes: "INTEGER",
  observabilityCpuMs: "INTEGER",
  observabilityMemoryBytes: "INTEGER",
  // How late timers of the database service ran.
  databaseLoopDelayP99Ms: "REAL",
  databaseLoopDelayMaxMs: "REAL",
  mainDatabaseBytes: "INTEGER",
  mainWalBytes: "INTEGER",
  volumeFreeBytes: "INTEGER",
  ...Object.fromEntries(
    ["write", "short", "report"].flatMap((pool) => [
      [`${pool}Requests`, "INTEGER"],
      [`${pool}QueuedMax`, "INTEGER"],
      [`${pool}WaitMaxMs`, "REAL"],
      [`${pool}WaitSumMs`, "REAL"],
      [`${pool}RunMaxMs`, "REAL"],
      [`${pool}RunSumMs`, "REAL"],
      // Ended while it ran, and never started.
      [`${pool}TimedOut`, "INTEGER"],
      [`${pool}Refused`, "INTEGER"],
    ]),
  ),
  // Of this service itself.
  received: "INTEGER",
  stored: "INTEGER",
  droppedOrdinary: "INTEGER",
  droppedErrors: "INTEGER",
  queuedRows: "INTEGER",
  oldestQueuedMs: "INTEGER",
  commitMaxMs: "REAL",
  storeBytes: "INTEGER",
};

const INTEGERS = new Set([
  "asn",
  "botScore",
  "userAgentLength",
  "flags",
  "validityCoverageFlags",
  "httpStatus",
  "receivedAt",
  "eventAt",
]);

function table(blobs, doubles) {
  const columns = [
    ...blobs.map((name, index) => ({ name, index, type: "TEXT" })),
    ...doubles.map((name, index) => ({
      name,
      index,
      type: INTEGERS.has(name) ? "INTEGER" : "REAL",
    })),
    // The version is the same in each row that is taken.
  ].filter(({ name }) => name !== RESERVED && name !== "schemaVersion");
  return { columns, blobs: blobs.length };
}
const POINTS = {
  requests: table(REQUEST_BLOBS, REQUEST_DOUBLES),
  invocations: table(INVOCATION_BLOBS, INVOCATION_DOUBLES),
};

/** Columns after the time of each table, with their types. */
export const TABLES = {
  requests: {
    siteId: "TEXT",
    ...Object.fromEntries(
      POINTS.requests.columns.map(({ name, type }) => [name, type]),
    ),
  },
  invocations: Object.fromEntries(
    POINTS.invocations.columns.map(({ name, type }) => [name, type]),
  ),
  runtime: RUNTIME_COLUMNS,
};

export const quoted = (name) => `"${name}"`;

/** `at` is when the data point was written, in milliseconds. */
export function createTable(dataset) {
  const columns = Object.entries(TABLES[dataset]).map(
    ([name, type]) => `${quoted(name)} ${type}`,
  );
  return `CREATE TABLE IF NOT EXISTS ${dataset} (at INTEGER NOT NULL, ${columns.join(", ")});
CREATE INDEX IF NOT EXISTS ${dataset}_at ON ${dataset} (at);`;
}

export function insertInto(dataset) {
  const names = ["at", ...Object.keys(TABLES[dataset])];
  return `INSERT INTO ${dataset} (${names.map(quoted).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
}

// The details of an invocation say mostly the same, and without this they would
// take two thirds of the space. Files that are on a volume were written with
// this text: never change it, but add another one with a number of its own.
const DICTIONARY = Buffer.from(
  `"truncation":{"queriesDropped":0,"phasesDropped":0,"signalsDropped":0,"detailsTruncated":false}}{"id":"do.schema_ready","count":1,"wallMs":{"id":"d1.total","count":1,"wallMs":{"v":2,"hotBasis":"api_wall","rankingCoverage":"complete","partial"{"v":2,"hotBasis":"unavailable","rankingCoverage":"unavailable","phases":[{"id":"do.fetch.handler","count":1,"wallMs":0},{"id":"background.drain","count":1,"wallMs":0},{"id":"do.fetch","count":1,"wallMs":0},{"id":"route.handler","count":1,"wallMs":0}],"queries":[],"resources":{"externalFetches":0,"kvOps":0,"r2Ops":0,"doSqlStatements":0,"doSqlRowsWritten":null,"doSqlRowsWrittenCoverage":"unavailable","wsLifetimeMs":null,"d1Finished":0,"d1Unobserved":0,"d1Settled":0,"d1Attempts":null,"errorEvents":0},"coverage":{"query":"complete","queryGranularity":"none","templateStatements":0,"familyStatements":0,"unknownStatements":0,"rowsReadObservedStatements":0,"rowsWrittenObservedStatements":0,"queryDetails":"complete","filter":"unavailable"},"signals":[],"truncation":{"queriesDropped":0,"phasesDropped":0`,
);
const packing = { dictionary: DICTIONARY, level: 1, memLevel: 5 };

/** Long texts become a blob: the number of the dictionary, then the rest. */
export function pack(value) {
  if (!value || value.length < 200) return value;
  return Buffer.concat([
    Buffer.of(1),
    deflateRawSync(Buffer.from(value), packing),
  ]);
}
export function unpack(value) {
  if (!(value instanceof Uint8Array)) return value ?? "";
  if (value[0] !== 1) return "";
  return inflateRawSync(value.subarray(1), packing).toString("utf8");
}

const MAX_TEXT = 8_192;
const text = (value) =>
  typeof value === "string" && value ? value.slice(0, MAX_TEXT) : null;
const number = (value, type) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return type === "INTEGER" ? Math.trunc(value) : value;
};

/** Without user, query and fragment, which may hold what is nobody's business. */
export function plainUrl(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value);
    // An origin alone has no slash, and no other text should get one.
    if (url.pathname === "/" && !/\/(?:$|[?#])/.test(value)) return url.origin;
    return url.origin === "null"
      ? `${url.protocol}${url.pathname}`
      : `${url.origin}${url.pathname}`;
  } catch {
    return value.split(/[?#]/, 1)[0];
  }
}

// What the details of a request may say. The rest has columns of its own.
const METADATA = new Set([
  "requestUrl",
  "requestPathname",
  "referer",
  "secFetchSite",
  "secFetchMode",
  "secFetchDest",
  "tlsVersion",
  "tlsCipher",
  "tlsClientExtensionsSha1",
  "requestPriority",
  "botManagement",
  "eventId",
  "visitId",
  "previousVisitId",
  "visibilityState",
  "eventName",
]);

function metadata(json) {
  let all;
  try {
    all = JSON.parse(json);
  } catch {
    return null;
  }
  const kept = {};
  for (const [name, value] of Object.entries(all ?? {})) {
    if (!METADATA.has(name) || value === null || value === "") continue;
    kept[name] =
      name === "requestUrl" || name === "referer" ? plainUrl(value) : value;
  }
  return text(JSON.stringify(kept));
}

/**
 * @param {"requests" | "invocations"} dataset
 * @param {{ indexes?: string[], blobs?: string[], doubles?: number[] }} point
 * @returns {unknown[] | null} the values after `at`; null if it is no data
 *   point of a version that this service knows
 */
export function rowOf(dataset, point) {
  const { blobs, doubles } = point ?? {};
  const shape = POINTS[dataset];
  if (!shape || !Array.isArray(blobs) || !Array.isArray(doubles)) return null;
  if (doubles.at(-1) !== SCHEMA_VERSION || doubles.length !== 20) return null;
  const row = shape.columns.map(({ name, index, type }) => {
    if (type !== "TEXT") return number(doubles[index], type);
    if (name === "metadataJson") return metadata(blobs[index]);
    if (name === "safeDetailsJson") return pack(text(blobs[index]));
    if (name === "origin") return text(plainUrl(blobs[index]));
    return text(blobs[index]);
  });
  return dataset === "requests" ? [text(point.indexes?.[0]), ...row] : row;
}

const MB = 2 ** 20;
/**
 * How long and how much is kept; whichever ends first. A file is deleted as a
 * whole, so the newest eighth is always there.
 */
export const LEVELS = {
  light: { mb: 256, days: { requests: 7, invocations: 14, runtime: 30 } },
  standard: { mb: 1_024, days: { requests: 30, invocations: 90, runtime: 90 } },
  detailed: {
    mb: 4_096,
    days: { requests: 90, invocations: 90, runtime: 365 },
  },
};

/** The chosen level, or null when nothing is to be kept. */
export function observabilityLevel(env) {
  const off = /^(?:1|true|yes|on)$/i.test(
    env.INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED?.trim() ?? "",
  );
  const name =
    env.INSIGHTFLARE_OBSERVABILITY?.trim().toLowerCase() || DEFAULT_LEVEL;
  if (name !== "off" && !Object.hasOwn(LEVELS, name))
    throw new Error(
      `INSIGHTFLARE_OBSERVABILITY must be off, ${Object.keys(LEVELS).join(", ")}.`,
    );
  if (off || name === "off") return null;
  const { mb, days } = LEVELS[name];
  return { name, bytes: mb * MB, days };
}
export const DEFAULT_LEVEL = "light";

/** The directory on the volume. */
export const OBSERVABILITY = "observability";

const FILE = /^(requests|invocations|runtime)-(\d{4}-\d\d-\d\d)-(\d+)\.sqlite$/;
export const fileName = (dataset, day, part) =>
  `${dataset}-${day}-${part}.sqlite`;
/** @returns {{ name: string, dataset: string, day: string, part: number } | null} */
export function parseFileName(name) {
  const [, dataset, day, part] = FILE.exec(name) ?? [];
  return dataset ? { name, dataset, day, part: Number(part) } : null;
}
export const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

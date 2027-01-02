import { addUsage, type Snapshot, type StepUsage, type Usage } from "./model";
import type { Resource } from "./pricing";

/** Read-only calls to Cloudflare's own usage data for one time window. */

const API = "https://api.cloudflare.com/client/v4";
const HOUR = 3_600_000;
const GB = 1e9;
/** Log events carry their size but cannot be summed by it, so it is sampled. */
const SAMPLES_PER_SLICE = 60;
const SLICES = 12;
/** The log API also limits the bytes it scans, so go easy and wait on 429. */
const PARALLEL = 4;
const ATTEMPTS = 12;
/** Most rows one group of a GraphQL query returns. */
const PAGE = 5000;
/** Written once per pageview, visit end, session end and custom event up to
 * v0.8. Later versions have neither; a window across the update has both. */
const RETIRED_DATASETS = [
  "insightflare_traffic_events",
  "insightflare_event_facts",
];
/** Tables the Durable Object flushes to; the rest belongs to cron and admin. */
const WRITE_TABLES = new Set([
  "visits",
  "events",
  "ingest_streams",
  "event_names",
]);

export interface CollectOptions {
  accountId: string;
  token: string;
  script: string;
  database: string;
  from: number;
  to: number;
  fetch?: typeof fetch;
}

interface Filter {
  key: string;
  operation: "eq" | "neq";
  type: "string";
  value: string;
}
const is = (key: string, value: string): Filter => ({
  key,
  operation: "eq",
  type: "string",
  value,
});

type Row = {
  count?: number;
  dimensions: Record<string, string>;
  sum: Record<string, number>;
  max: Record<string, number>;
};

interface LogEvent {
  $metadata?: { eventSize?: number };
}

/** Table a statement writes to, or null for anything that is not a write. */
export function writtenTable(sql: string): string | null {
  const match =
    /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?)\s+["`[]?(\w+)/i.exec(
      sql,
    );
  if (match) return match[1]!.toLowerCase();
  const index =
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[\s\S]*?\bON\s+["`[]?(\w+)/i.exec(sql);
  return index ? `index on ${index[1]!.toLowerCase()}` : null;
}

export function defaultWindow(now = Date.now()): { from: number; to: number } {
  // Usage data lags by some minutes, so leave the running hour out.
  const to = Math.floor((now - HOUR / 4) / HOUR) * HOUR;
  return { from: to - 24 * HOUR, to };
}

export async function collect(options: CollectOptions): Promise<Snapshot> {
  const { accountId, token, script, database, from, to } = options;
  const request = options.fetch ?? fetch;
  if (from % HOUR || to % HOUR || to <= from)
    throw new Error("The window must start and end on a full UTC hour");

  const pause = (attempt: number) =>
    options.fetch ? 0 : Math.min(15_000, 2000 * (attempt + 1));
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      const response = await request(`${API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      });
      if (
        (response.status === 429 || response.status >= 500) &&
        attempt < ATTEMPTS
      ) {
        await new Promise((done) => setTimeout(done, pause(attempt)));
        continue;
      }
      const text = await response.text();
      if (!response.ok)
        throw new Error(
          `${path}: HTTP ${response.status} ${text.slice(0, 200)}`,
        );
      return JSON.parse(text);
    }
  };
  const account = `/accounts/${accountId}`;
  const list = async <T>(path: string) =>
    ((await call(`${account}${path}`)) as { result: T[] }).result;

  const namespaces = await list<{ id: string; script: string; class: string }>(
    "/workers/durable_objects/namespaces?per_page=1000",
  );
  const databases = await list<{ uuid: string; name: string }>(
    `/d1/database?per_page=1000`,
  );
  const ingestNamespace = namespaces.find(
    (item) => item.script === script && item.class === "IngestDurableObject",
  )?.id;
  const databaseId = databases.find((item) => item.name === database)?.uuid;
  if (!ingestNamespace)
    throw new Error(`No ingest Durable Object in ${script}`);
  if (!databaseId) throw new Error(`No D1 database named ${database}`);
  const ownNamespaces = new Set(
    namespaces.filter((item) => item.script === script).map(({ id }) => id),
  );

  // Totals: the account's usage analytics, split by owner.
  const iso = (time: number) => new Date(time).toISOString().slice(0, 19) + "Z";
  const hours = `datetimeHour_geq:"${iso(from)}",datetimeHour_lt:"${iso(to)}"`;
  const graphql = (await call("/graphql", {
    query: `{viewer{accounts(filter:{accountTag:"${accountId}"}){
      workers:workersInvocationsAdaptive(limit:${PAGE},filter:{${hours}}){dimensions{scriptName eventType}sum{requests cpuTimeUs}}
      calls:durableObjectsInvocationsAdaptiveGroups(limit:${PAGE},filter:{${hours}}){dimensions{namespaceId type}sum{requests}}
      objects:durableObjectsPeriodicGroups(limit:${PAGE},filter:{${hours}}){dimensions{namespaceId}sum{duration rowsRead rowsWritten}}
      d1:d1AnalyticsAdaptiveGroups(limit:${PAGE},filter:{${hours}}){dimensions{databaseId}sum{rowsRead rowsWritten}}
      statements:d1QueriesAdaptiveGroups(limit:${PAGE},orderBy:[sum_rowsWritten_DESC],filter:{databaseId:"${databaseId}",${hours}}){dimensions{query}sum{rowsRead rowsWritten}}
      kv:kvOperationsAdaptiveGroups(limit:${PAGE},filter:{actionType:"read",${hours}}){dimensions{namespaceId}sum{requests}}
      d1Size:d1StorageAdaptiveGroups(limit:${PAGE},filter:{${hours}}){dimensions{databaseId datetimeHour}max{databaseSizeBytes}}
      objectSize:durableObjectsSqlStorageGroups(limit:${PAGE},filter:{${hours}}){dimensions{namespaceId datetimeHour}max{storedBytes}}
      points:workersAnalyticsEngineAdaptiveGroups(limit:${PAGE},filter:{${hours}}){count dimensions{dataset}}
    }}}`,
  })) as {
    errors?: Array<{ message: string }>;
    data: { viewer: { accounts: [Record<string, Row[]>] } };
  };
  if (graphql.errors?.length)
    throw new Error(`GraphQL: ${graphql.errors[0]!.message}`);
  const usage = graphql.data.viewer.accounts[0];
  // A full page means missing rows. Statements are sorted, so theirs are tiny.
  for (const [group, rows] of Object.entries(usage))
    if (group !== "statements" && rows.length >= PAGE)
      throw new Error(`Too much usage data (${group}): use a shorter window`);
  const total = (
    group: string,
    field: string,
    keep: (dimensions: Record<string, string>) => boolean = () => true,
  ) =>
    usage[group]!.reduce(
      (sum, row) =>
        keep(row.dimensions)
          ? sum + (field === "count" ? (row.count ?? 0) : row.sum[field]!)
          : sum,
      0,
    );

  // Split by route: Workers Logs keeps one event per call for seven days.
  let running = 0;
  const waiting: Array<() => void> = [];
  const logs: typeof queryLogs = async (body) => {
    if (running >= PARALLEL)
      await new Promise<void>((next) => waiting.push(next));
    else running++;
    try {
      return await queryLogs(body);
    } finally {
      // Hand the slot on; only an idle queue gives it back.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
  const queryLogs = async (body: Record<string, unknown>) =>
    (
      (await call(`${account}/workers/observability/telemetry/query`, {
        queryId: "insightflare-cost",
        ...body,
      })) as {
        result: {
          calculations?: Array<{
            alias: string;
            aggregates: Array<{ value: number }>;
          }>;
          events?: { events: LogEvent[] };
        };
      }
    ).result;
  /** Only events that carry every key are added up. */
  const sums = async (filters: Filter[], keys: string[]) => {
    const { calculations } = await logs({
      view: "calculations",
      timeframe: { from, to },
      limit: 10,
      parameters: {
        datasets: ["cloudflare-workers"],
        filters,
        calculations: keys.length
          ? keys.map((key) => ({
              operator: "sum",
              key,
              keyType: "number",
              alias: key,
            }))
          : [{ operator: "count", alias: "count" }],
      },
    });
    return (keys.length ? keys : ["count"]).map(
      (alias) =>
        calculations?.find((item) => item.alias === alias)?.aggregates[0]
          ?.value ?? 0,
    );
  };
  const sum = async (filters: Filter[], key: string) =>
    (await sums(filters, [key]))[0]!;
  let sampled = 0;
  const volume = async (filters: Filter[]) => {
    const count = (await sums(filters, []))[0]!;
    if (!count) return { count, gb: 0 };
    const slice = (to - from) / SLICES;
    const length = Math.min(slice, 600_000);
    let bytes = 0;
    let events = 0;
    const page = async (start: number, end: number) =>
      (
        await logs({
          view: "events",
          timeframe: { from: start, to: end },
          limit: SAMPLES_PER_SLICE,
          parameters: { datasets: ["cloudflare-workers"], filters },
        })
      ).events?.events ?? [];
    let sample = (
      await Promise.all(
        Array.from({ length: SLICES }, (_, index) => {
          // A different minute in every slice, so no cron tick is overrepresented.
          const offset = (((index * 17) % 50) / 50) * (slice - length);
          const start = Math.floor(from + index * slice + offset);
          return page(start, Math.floor(start + length));
        }),
      )
    ).flat();
    // A rare route can miss every slice.
    if (!sample.length) sample = await page(from, to);
    for (const event of sample) {
      bytes += event.$metadata?.eventSize ?? 0;
      events++;
    }
    sampled += events;
    if (!events) throw new Error("No log events to measure in this window");
    return { count, gb: (count * bytes) / events / GB };
  };

  const ours = is("$workers.scriptName", script);
  const fromCloudflare = is("$metadata.type", "cf-worker-event");
  const own = is("$metadata.type", "cf-worker");
  const object = is("$workers.entrypoint", "IngestDurableObject");
  const trigger = (value: string) => is("$metadata.trigger", value);
  const route = (value: string) => is("request.route", value);
  interface Source {
    calls: Filter[][];
    records: Filter[][];
  }
  const sources: Record<keyof Snapshot["steps"], Source> = {
    submit: {
      calls: [
        "POST /submit",
        "OPTIONS /submit",
        "POST /collect",
        "OPTIONS /collect",
      ].map((value) => [ours, fromCloudflare, trigger(value)]),
      records: ["/submit", "/collect"].map((value) => [
        ours,
        own,
        is("source", "worker"),
        route(value),
      ]),
    },
    ingest: {
      calls: ["POST /ingest", "POST /events"].map((value) => [
        ours,
        fromCloudflare,
        object,
        trigger(value),
      ]),
      records: ["/ingest", "/events"].map((value) => [
        ours,
        own,
        object,
        route(value),
      ]),
    },
    alarm: {
      calls: [
        [ours, fromCloudflare, object, is("$workers.eventType", "alarm")],
      ],
      records: [[ours, own, object, is("trigger", "alarm")]],
    },
    reconcile: {
      calls: [[ours, fromCloudflare, object, trigger("POST /reconcile")]],
      records: [[ours, own, object, route("/reconcile")]],
    },
  };

  interface Measured {
    calls: number;
    callGb: number;
    records: number;
    recordGb: number;
    cpuMs: number;
    wallMs: number;
    rowsRead: number;
    rowsWritten: number;
  }
  const measure = async ({ calls, records }: Source): Promise<Measured> => {
    const result: Measured = {
      calls: 0,
      callGb: 0,
      records: 0,
      recordGb: 0,
      cpuMs: 0,
      wallMs: 0,
      rowsRead: 0,
      rowsWritten: 0,
    };
    await Promise.all([
      ...calls.map(async (filters) => {
        const { count, gb } = await volume(filters);
        if (!count) return;
        const [cpuMs, wallMs] = (await sums(filters, [
          "$workers.cpuTimeMs",
          "$workers.wallTimeMs",
        ])) as [number, number];
        result.calls += count;
        result.callGb += gb;
        result.cpuMs += cpuMs;
        result.wallMs += wallMs;
      }),
      ...records.map(async (filters) => {
        const { count, gb } = await volume(filters);
        if (!count) return;
        const read = await sum(filters, "performance.doSqlRowsRead");
        const written = await sum(filters, "performance.doSqlRowsWritten");
        result.records += count;
        result.recordGb += gb;
        result.rowsRead += read;
        result.rowsWritten += written;
      }),
    ]);
    return result;
  };
  const [submitted, appended, woken, swept] = await Promise.all([
    measure(sources.submit),
    measure(sources.ingest),
    measure(sources.alarm),
    measure(sources.reconcile),
  ]);
  const measured = {
    submit: submitted,
    ingest: appended,
    alarm: woken,
    reconcile: swept,
  };
  const [callLogs, ownLogs, foreignLogs] = await Promise.all([
    volume([ours, fromCloudflare]),
    volume([ours, own]),
    volume([
      {
        key: "$workers.scriptName",
        operation: "neq",
        type: "string",
        value: script,
      },
    ]),
  ]);
  const scriptLogs = callLogs.gb + ownLogs.gb;
  const logCpuMs = await sum(
    [ours, fromCloudflare, is("$workers.executionModel", "stateless")],
    "$workers.cpuTimeMs",
  );

  // Logs round CPU to whole milliseconds and the object shares its active time
  // between overlapping calls, so logs give shares and analytics the totals.
  const isScript = (d: Record<string, string>) => d.scriptName === script;
  const isIngest = (d: Record<string, string>) =>
    d.namespaceId === ingestNamespace;
  const scriptCpuMs = total("workers", "cpuTimeUs", isScript) / 1000;
  const share = (field: "wallMs" | "rowsRead" | "rowsWritten") => {
    const all =
      measured.ingest[field] +
      measured.alarm[field] +
      measured.reconcile[field];
    return (step: "ingest" | "alarm" | "reconcile") =>
      all ? measured[step][field] / all : 0;
  };
  const wall = share("wallMs");
  const rowsRead = share("rowsRead");
  const rowsWritten = share("rowsWritten");
  const duration = total("objects", "duration", isIngest);
  const objectRead = total("objects", "rowsRead", isIngest);
  const objectWritten = total("objects", "rowsWritten", isIngest);

  const d1Tables: Record<string, number> = {};
  let statementRows = 0;
  let writeRowsRead = 0;
  for (const row of usage.statements!) {
    const table = writtenTable(row.dimensions.query!);
    if (!table) continue;
    const written = row.sum.rowsWritten!;
    statementRows += written;
    if (written) d1Tables[table] = (d1Tables[table] ?? 0) + written;
    if (WRITE_TABLES.has(table)) writeRowsRead += row.sum.rowsRead!;
  }
  const databaseWritten = total(
    "d1",
    "rowsWritten",
    (d) => d.databaseId === databaseId,
  );
  // Both counts are sampled; the database total is the one behind the bill.
  const toBilled = statementRows ? databaseWritten / statementRows : 0;
  for (const table of Object.keys(d1Tables)) d1Tables[table]! *= toBilled;
  const writePathRows = Object.entries(d1Tables).reduce(
    (rows, [table, written]) =>
      WRITE_TABLES.has(table) ? rows + written : rows,
    0,
  );

  const points = (datasets: string[]) =>
    total("points", "count", (d) => datasets.includes(d.dataset!));
  const objectStep = (step: "ingest" | "alarm" | "reconcile"): StepUsage => ({
    doRequests: measured[step].calls,
    doGbSeconds: duration * wall(step),
    doRowsRead: objectRead * rowsRead(step),
    doRowsWritten: objectWritten * rowsWritten(step),
    logGb: measured[step].callGb + measured[step].recordGb,
    invocationLogGb: measured[step].callGb,
    aePoints: measured[step].records,
    invocationPoints: measured[step].records,
  });
  const requestPoints = points(["insightflare_request_events"]);
  const ingest = objectStep("ingest");
  // No row at all means no longer written, which is not the same as zero.
  const factPoints = usage.points!.some((row) =>
    RETIRED_DATASETS.includes(row.dimensions.dataset!),
  )
    ? points(RETIRED_DATASETS)
    : null;
  const kvReads =
    (await sum([ours, own, route("/submit")], "performance.kvOperations")) +
    (await sum([ours, own, route("/collect")], "performance.kvOperations"));
  const steps: Snapshot["steps"] = {
    submit: {
      workerRequests: measured.submit.calls,
      workerCpuMs: logCpuMs
        ? (measured.submit.cpuMs * scriptCpuMs) / logCpuMs
        : 0,
      kvReads,
      logGb: measured.submit.callGb + measured.submit.recordGb,
      invocationLogGb: measured.submit.callGb,
      aePoints: measured.submit.records + requestPoints,
      invocationPoints: measured.submit.records,
    },
    ingest: { ...ingest, aePoints: ingest.aePoints! + (factPoints ?? 0) },
    alarm: {
      ...objectStep("alarm"),
      d1RowsWritten: writePathRows,
      d1RowsRead: writeRowsRead,
    },
    reconcile: objectStep("reconcile"),
  };

  // WebSocket messages to a hibernating object are billed 20 to 1.
  const objectCalls = (keep: (d: Record<string, string>) => boolean) =>
    total("calls", "requests", (d) => d.type !== "hibernation" && keep(d)) +
    total("calls", "requests", (d) => d.type === "hibernation" && keep(d)) / 20;
  const totals = (inScript: boolean): Usage => {
    const worker = (d: Record<string, string>) => isScript(d) === inScript;
    const namespace = (d: Record<string, string>) =>
      ownNamespaces.has(d.namespaceId!) === inScript;
    const base = (d: Record<string, string>) =>
      (d.databaseId === databaseId) === inScript;
    return {
      workerRequests: total(
        "workers",
        "requests",
        (d) => d.eventType !== "rpc" && worker(d),
      ),
      workerCpuMs: total("workers", "cpuTimeUs", worker) / 1000,
      doRequests: objectCalls(namespace),
      doGbSeconds: total("objects", "duration", namespace),
      doRowsRead: total("objects", "rowsRead", namespace),
      doRowsWritten: total("objects", "rowsWritten", namespace),
      d1RowsRead: total("d1", "rowsRead", base),
      d1RowsWritten: total("d1", "rowsWritten", base),
      // KV is not split by Worker here; one namespace can serve several.
      kvReads: inScript
        ? kvReads
        : Math.max(0, total("kv", "requests") - kvReads),
      logGb: inScript ? scriptLogs : foreignLogs.gb,
      aePoints: total(
        "points",
        "count",
        (d) => d.dataset!.startsWith("insightflare_") === inScript,
      ),
    };
  };
  const scriptTotals = totals(true);
  const writeTotals = addUsage(...Object.values(steps));
  const otherInScript: Usage = {};
  for (const [resource, value] of Object.entries(scriptTotals) as Array<
    [Resource, number]
  >)
    otherInScript[resource] = Math.max(0, value - (writeTotals[resource] ?? 0));

  // Newest size of each database or namespace, and the oldest one for growth.
  const sizes = (group: string, owner: string, field: string) => {
    const seen = new Map<string, { first: number; last: number }>();
    const rows = [...usage[group]!].sort((a, b) =>
      a.dimensions.datetimeHour! < b.dimensions.datetimeHour! ? -1 : 1,
    );
    for (const row of rows) {
      const id = row.dimensions[owner]!;
      const last = row.max[field]! / GB;
      seen.set(id, { first: seen.get(id)?.first ?? last, last });
    }
    return seen;
  };
  const d1Sizes = sizes("d1Size", "databaseId", "databaseSizeBytes");
  const objectSizes = sizes("objectSize", "namespaceId", "storedBytes");
  const all = (stored: Map<string, { last: number }>) =>
    [...stored.values()].reduce((gb, { last }) => gb + last, 0);
  const ownDatabase = d1Sizes.get(databaseId);

  // The object gets one call per record, whichever route it came in by.
  const records = measured.ingest.calls;
  if (!records) throw new Error("No records were ingested in this window");
  return {
    schema: 1,
    script,
    from: iso(from),
    to: iso(to),
    records,
    steps,
    otherInScript,
    otherInAccount: totals(false),
    stored: {
      d1: ownDatabase?.last ?? 0,
      objects: objectSizes.get(ingestNamespace)?.last ?? 0,
      accountD1: all(d1Sizes),
      accountObjects: all(objectSizes),
      d1Added: ownDatabase ? ownDatabase.last - ownDatabase.first : 0,
    },
    d1Tables: Object.fromEntries(
      Object.entries(d1Tables)
        .sort((a, b) => b[1] - a[1])
        .map(([table, rows]) => [table, Math.round(rows)]),
    ),
    checks: {
      logEventsSampled: sampled,
      retiredDatasetPoints: factPoints ?? "not written",
      workerCallsInLogs: measured.submit.calls,
      objectCallsInLogs:
        measured.ingest.calls + measured.alarm.calls + measured.reconcile.calls,
      objectCallsInAnalytics: total("calls", "requests", isIngest),
      objectRowsWrittenInLogs:
        measured.ingest.rowsWritten +
        measured.alarm.rowsWritten +
        measured.reconcile.rowsWritten,
      objectRowsWrittenInAnalytics: objectWritten,
      objectActiveSeconds: Math.round(duration / 0.128),
      objectCallWallSeconds: Math.round(
        (measured.ingest.wallMs +
          measured.alarm.wallMs +
          measured.reconcile.wallMs) /
          1000,
      ),
      d1RowsWrittenByObjectInLogs: await sum(
        [ours, own, object],
        "performance.d1RowsWritten",
      ),
      d1RowsWrittenByStatements: Math.round(statementRows),
      d1RowsWrittenInAnalytics: databaseWritten,
    },
  };
}

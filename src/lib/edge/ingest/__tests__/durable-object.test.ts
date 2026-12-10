import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AnalyticsEnginePoint } from "@/lib/edge/analytics-engine/schema";
import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import {
  readActiveRealtimeVisits,
  readActiveRealtimeVisitsWithCoverage,
  readRecentRealtimeEvents,
} from "@/lib/edge/ingest/realtime";
import {
  readWebSocketLease,
  REALTIME_LEASE_HEADER,
  REALTIME_LEASE_MAX_MS,
  REALTIME_USER_HEADER,
  WEBSOCKET_ATTACHMENT_VERSION,
} from "@/lib/edge/ingest/websocket-support";
import type {
  Env,
  IngestEnvelopePayload,
  TrackerClientPayload,
} from "@/lib/edge/types";
import { decodeSnapshotBlocks } from "@/lib/realtime/snapshot-codec";
import { REALTIME_REFRESH_SNAPSHOT } from "@/lib/realtime/types";
const NOW = Date.UTC(2026, 4, 25, 12, 0, 0);
const VISIT_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const RECENT_EVENT_RETENTION_MS = 30 * 60 * 1000;
type SqlBinding = string | number | null;
type SqlRow = Record<string, unknown>;
const VISIT_COLUMNS = [
  "visit_id",
  "site_id",
  "site_pk",
  "visitor_id",
  "session_id",
  "status",
  "started_at",
  "last_activity_at",
  "ended_at",
  "finalized_at",
  "duration_ms",
  "duration_source",
  "exit_reason",
  "pathname",
  "query_string",
  "hash_fragment",
  "hostname",
  "title",
  "referrer_url",
  "referrer_host",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "is_eu",
  "country",
  "region",
  "region_code",
  "city",
  "continent",
  "latitude",
  "longitude",
  "postal_code",
  "metro_code",
  "timezone",
  "as_organization",
  "ua_raw",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device_type",
  "screen_width",
  "screen_height",
  "language",
  "user_id",
  "user_name",
  "perf_ttfb_ms",
  "perf_fcp_ms",
  "perf_lcp_ms",
  "perf_cls",
  "perf_inp_ms",
  "ae_synced_at",
  "created_at",
  "updated_at",
] as const;
const BUFFERED_VISIT_COLUMNS = [
  ...VISIT_COLUMNS.filter(
    (column) => column !== "ae_synced_at" && column !== "site_pk",
  ),
  "hidden_at",
  "dirty",
  "flush_attempts",
  "last_flush_error",
  "next_due_at",
  "flush_due_at",
  "buffer_revision",
] as const;
type VisitColumn = (typeof VISIT_COLUMNS)[number];
type BufferedVisitColumn = (typeof BUFFERED_VISIT_COLUMNS)[number];
type VisitRecord = Record<VisitColumn, SqlBinding>;
type BufferedVisitRecord = Record<BufferedVisitColumn, SqlBinding>;
class SqlResult<T extends SqlRow = SqlRow> {
  readonly rowsWritten: number;

  constructor(
    private readonly rows: T[],
    rowsWritten: number,
  ) {
    this.rowsWritten = rowsWritten;
  }

  toArray(): T[] {
    return this.rows;
  }
}
class SqliteSqlStorage {
  readonly db = new DatabaseSync(":memory:");

  exec(query: string, ...bindings: SqlBinding[]): SqlResult {
    const normalized = query.trim().toUpperCase();
    const statement = this.db.prepare(query);
    if (
      normalized.startsWith("SELECT") ||
      normalized.startsWith("PRAGMA") ||
      normalized.startsWith("WITH") ||
      normalized.startsWith("EXPLAIN")
    ) {
      return new SqlResult(
        statement.all(...bindings).map((row) => ({ ...row })),
        0,
      );
    }
    const result = statement.run(...bindings);
    return new SqlResult([], Number(result.changes ?? 0));
  }

  close(): void {
    this.db.close();
  }
}
class FakeD1Statement {
  private bindings: SqlBinding[] = [];

  constructor(
    private readonly d1: FakeD1Database,
    private readonly query: string,
  ) {}

  bind(...bindings: SqlBinding[]): this {
    this.bindings = bindings;
    return this;
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    if (this.d1.failRunCalls > 0) {
      this.d1.failRunCalls -= 1;
      throw new Error("forced run failure");
    }
    const result = this.d1.db.prepare(this.query).run(...this.bindings);
    return {
      success: true,
      meta: { changes: Number(result.changes ?? 0) },
    };
  }

  async all<T extends SqlRow = SqlRow>(): Promise<{ results: T[] }> {
    return {
      results: this.d1.db
        .prepare(this.query)
        .all(...this.bindings)
        .map((row) => ({ ...row }) as T),
    };
  }

  async first<T extends SqlRow = SqlRow>(): Promise<T | null> {
    if (this.d1.failFirstCalls > 0) {
      this.d1.failFirstCalls -= 1;
      throw new Error("forced first failure");
    }
    const row = this.d1.db.prepare(this.query).get(...this.bindings);
    return row ? ({ ...row } as T) : null;
  }
}
type FakeBatchHook = (statements: FakeD1Statement[]) => void | Promise<void>;
class FakeD1Database {
  readonly db = new DatabaseSync(":memory:");
  failBatchCalls = 0;
  failFirstCalls = 0;
  failRunCalls = 0;
  beforeBatch: FakeBatchHook | null = null;
  readonly prepare = vi.fn((query: string) => new FakeD1Statement(this, query));
  readonly batch = vi.fn(async (statements: FakeD1Statement[]) => {
    if (this.failBatchCalls > 0) {
      this.failBatchCalls -= 1;
      throw new Error("forced batch failure");
    }
    if (this.beforeBatch) {
      const hook = this.beforeBatch;
      this.beforeBatch = null;
      await hook(statements);
    }
    for (const statement of statements) {
      await statement.run();
    }
    return statements.map(() => ({ success: true }));
  });

  constructor() {
    this.db.exec(`
      CREATE TABLE site_identities (
        site_pk INTEGER PRIMARY KEY,
        site_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE visits (
        visit_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        visitor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        ended_at INTEGER,
        finalized_at INTEGER,
        duration_ms INTEGER,
        duration_source TEXT,
        exit_reason TEXT,
        pathname TEXT NOT NULL,
        query_string TEXT NOT NULL DEFAULT '',
        hash_fragment TEXT NOT NULL DEFAULT '',
        hostname TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        referrer_url TEXT NOT NULL DEFAULT '',
        referrer_host TEXT NOT NULL DEFAULT '',
        utm_source TEXT NOT NULL DEFAULT '',
        utm_medium TEXT NOT NULL DEFAULT '',
        utm_campaign TEXT NOT NULL DEFAULT '',
        utm_term TEXT NOT NULL DEFAULT '',
        utm_content TEXT NOT NULL DEFAULT '',
        is_eu INTEGER NOT NULL DEFAULT 0,
        country TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        region_code TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        continent TEXT NOT NULL DEFAULT '',
        latitude REAL,
        longitude REAL,
        postal_code TEXT NOT NULL DEFAULT '',
        metro_code TEXT NOT NULL DEFAULT '',
        timezone TEXT NOT NULL DEFAULT '',
        as_organization TEXT NOT NULL DEFAULT '',
        ua_raw TEXT NOT NULL DEFAULT '',
        browser TEXT NOT NULL DEFAULT '',
        browser_version TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '',
        os_version TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT '',
        screen_width INTEGER,
        screen_height INTEGER,
        language TEXT NOT NULL DEFAULT '',
        user_id TEXT,
        user_name TEXT,
        perf_ttfb_ms REAL,
        perf_fcp_ms REAL,
        perf_lcp_ms REAL,
        perf_cls REAL,
        perf_inp_ms REAL,
        ae_synced_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE custom_event_names (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        UNIQUE(site_pk, name)
      );
      CREATE TABLE custom_event_json_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        "key" TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        UNIQUE(site_pk, "key")
      );
      CREATE TABLE custom_event_json_paths (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        UNIQUE(site_pk, path)
      );
      CREATE TABLE custom_events (
        event_pk INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        visit_id TEXT NOT NULL,
        event_name_id INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        node_count INTEGER NOT NULL,
        value_count INTEGER NOT NULL,
        user_id TEXT,
        ae_synced_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE custom_event_json_nodes (
        event_pk INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        parent_node_id INTEGER,
        key_id INTEGER,
        path_id INTEGER NOT NULL,
        value_type INTEGER NOT NULL,
        member_order INTEGER,
        array_index INTEGER,
        depth INTEGER NOT NULL,
        UNIQUE(event_pk, node_id)
      );
      CREATE TABLE custom_event_json_values (
        event_pk INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        site_id TEXT NOT NULL,
        site_pk INTEGER NOT NULL,
        event_name_id INTEGER NOT NULL,
        path_id INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,
        scope_node_id INTEGER,
        value_type INTEGER NOT NULL,
        string_value TEXT,
        string_hash TEXT,
        number_value REAL,
        boolean_value INTEGER,
        UNIQUE(event_pk, node_id, path_id)
      );

      INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site-1');

    `);
  }

  insertVisit(overrides: Partial<VisitRecord> = {}): VisitRecord {
    const row = visitRecord(overrides);
    const placeholders = VISIT_COLUMNS.map(() => "?").join(", ");
    this.db
      .prepare(
        `INSERT INTO visits (${VISIT_COLUMNS.join(", ")}) VALUES (${placeholders})`,
      )
      .run(...VISIT_COLUMNS.map((column) => row[column]));
    return row;
  }

  all<T extends SqlRow = SqlRow>(
    query: string,
    ...bindings: SqlBinding[]
  ): T[] {
    return this.db
      .prepare(query)
      .all(...bindings)
      .map((row) => ({ ...row }) as T);
  }

  close(): void {
    this.db.close();
  }
}
type FakeWebSocketEvent = "close" | "error";
type FakeWebSocketEventPayload = { code?: number };
class FakeWebSocket {
  accepted = false;
  closed = false;
  failSend = false;
  failClose = false;
  readonly sent: string[] = [];
  private attachment: unknown = null;
  private readonly listeners = new Map<
    FakeWebSocketEvent,
    Array<(event: FakeWebSocketEventPayload) => void>
  >();

  accept(): void {
    this.accepted = true;
  }

  serializeAttachment(attachment: unknown): void {
    this.attachment = attachment;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  send(payload: string): void {
    if (this.failSend || this.closed) {
      throw new Error("forced websocket send failure");
    }
    this.sent.push(payload);
  }

  close(): void {
    if (this.failClose) {
      throw new Error("forced websocket close failure");
    }
    this.closed = true;
  }

  addEventListener(
    event: FakeWebSocketEvent,
    listener: (event: FakeWebSocketEventPayload) => void,
  ): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  emit(
    event: FakeWebSocketEvent,
    payload: FakeWebSocketEventPayload = {},
  ): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(payload);
    }
  }
}
class FakeUpgradeResponse {
  readonly status: number;
  readonly webSocket: FakeWebSocket | undefined;

  constructor(
    private readonly body: BodyInit | null = null,
    init: ResponseInit & { webSocket?: FakeWebSocket } = {},
  ) {
    this.status = init.status ?? 200;
    this.webSocket = init.webSocket;
  }

  async text(): Promise<string> {
    return typeof this.body === "string" ? this.body : "";
  }
}
function toSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}
function visitRecord(overrides: Partial<VisitRecord> = {}): VisitRecord {
  return {
    visit_id: "visit-1",
    site_id: "site-1",
    site_pk: 1,
    visitor_id: "visitor-1",
    session_id: "session-1",
    status: "open",
    started_at: NOW - 1_000,
    last_activity_at: NOW - 1_000,
    ended_at: null,
    finalized_at: null,
    duration_ms: null,
    duration_source: null,
    exit_reason: null,
    pathname: "/docs",
    query_string: "",
    hash_fragment: "",
    hostname: "example.com",
    title: "Docs",
    referrer_url: "https://ref.example/start",
    referrer_host: "ref.example",
    utm_source: "",
    utm_medium: "",
    utm_campaign: "",
    utm_term: "",
    utm_content: "",
    is_eu: 0,
    country: "US",
    region: "California",
    region_code: "CA",
    city: "San Francisco",
    continent: "NA",
    latitude: 37.77,
    longitude: -122.42,
    postal_code: "94105",
    metro_code: "807",
    timezone: "America/Los_Angeles",
    as_organization: "Example ISP",
    ua_raw: "Mozilla/5.0",
    browser: "Chrome",
    browser_version: "120",
    os: "Windows",
    os_version: "11",
    device_type: "desktop",
    screen_width: 1440,
    screen_height: 900,
    language: "en-US",
    user_id: "",
    user_name: "",
    perf_ttfb_ms: null,
    perf_fcp_ms: null,
    perf_lcp_ms: null,
    perf_cls: null,
    perf_inp_ms: null,
    ae_synced_at: null,
    created_at: toSeconds(NOW),
    updated_at: toSeconds(NOW),
    ...overrides,
  };
}
function bufferedVisitRecord(
  overrides: Partial<BufferedVisitRecord> = {},
): BufferedVisitRecord {
  const base = visitRecord(overrides as Partial<VisitRecord>);
  const row = {
    ...Object.fromEntries(
      VISIT_COLUMNS.filter((column) => column !== "ae_synced_at").map(
        (column) => [column, base[column]],
      ),
    ),
    hidden_at: null,
    dirty: 1,
    flush_attempts: 0,
    last_flush_error: null,
    ...overrides,
  } as BufferedVisitRecord;
  const dirty = Number(row.dirty) === 1;
  const flushDueAt =
    row.flush_due_at === null || row.flush_due_at === undefined
      ? dirty
        ? NOW + 60_000
        : null
      : Number(row.flush_due_at);
  const lifecycleDueAt =
    row.status === "open"
      ? Number(row.last_activity_at) + VISIT_TIMEOUT_MS
      : row.status === "hidden_pending"
        ? Number(row.hidden_at ?? row.last_activity_at) +
          (row.hidden_at === null || row.hidden_at === undefined
            ? VISIT_TIMEOUT_MS
            : 30 * 60 * 1000)
        : null;
  row.flush_due_at = flushDueAt;
  row.next_due_at =
    row.next_due_at ??
    (flushDueAt === null
      ? lifecycleDueAt
      : lifecycleDueAt === null
        ? flushDueAt
        : Math.min(flushDueAt, lifecycleDueAt));
  row.buffer_revision = row.buffer_revision ?? 1;
  return row;
}
function insertBufferedVisit(
  sql: SqliteSqlStorage,
  overrides: Partial<BufferedVisitRecord> = {},
): BufferedVisitRecord {
  const row = bufferedVisitRecord(overrides);
  const placeholders = BUFFERED_VISIT_COLUMNS.map(() => "?").join(", ");
  sql.exec(
    `INSERT INTO buffered_visits (${BUFFERED_VISIT_COLUMNS.join(", ")}) VALUES (${placeholders})`,
    ...BUFFERED_VISIT_COLUMNS.map((column) => row[column]),
  );
  return row;
}
function insertBufferedCustomEvent(
  sql: SqliteSqlStorage,
  overrides: Partial<Record<string, SqlBinding>> = {},
): Record<string, SqlBinding> {
  const row: Record<string, SqlBinding> = {
    event_id: "event-1",
    site_id: "site-1",
    visit_id: "visit-1",
    occurred_at: NOW - 1_000,
    received_at: NOW,
    sequence: 0,
    event_name: "Test Event",
    event_data_json: "{}",
    user_id: "",
    dirty: 1,
    flush_attempts: 0,
    last_flush_error: null,
    next_due_at: NOW + 60_000,
    flush_due_at: NOW + 60_000,
    buffer_revision: 1,
    created_at: toSeconds(NOW),
    ...overrides,
  };
  const columns = Object.keys(row);
  sql.exec(
    `INSERT INTO buffered_custom_events (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ...columns.map((column) => row[column]),
  );
  return row;
}
interface TestDoContext {
  object: IngestDurableObject;
  sql: SqliteSqlStorage;
  d1: FakeD1Database;
  state: DurableObjectState;
  getAlarmAt: () => number | null;
}
function createTestDo(
  envOverrides: Partial<Env> = {},
  sql = new SqliteSqlStorage(),
): TestDoContext {
  const d1 = new FakeD1Database();
  let alarmAt: number | null = null;
  const storage = {
    sql,
    transactionSync: vi.fn((callback: () => unknown) => callback()),
    getAlarm: vi.fn(async () => alarmAt),
    setAlarm: vi.fn(async (scheduledAt: number) => {
      alarmAt = scheduledAt;
    }),
    deleteAlarm: vi.fn(async () => {
      alarmAt = null;
    }),
  };
  const sockets = new Set<FakeWebSocket>();
  const state = {
    storage,
    acceptWebSocket: vi.fn((socket: FakeWebSocket) => {
      socket.accept();
      sockets.add(socket);
    }),
    getWebSockets: vi.fn(() => sockets),
    setWebSocketAutoResponse: vi.fn(),
    blockConcurrencyWhile: vi.fn((callback: () => void | Promise<void>) =>
      Promise.resolve(callback()),
    ),
  } as unknown as DurableObjectState;
  const env = {
    DB: d1 as unknown as D1Database,
    INGEST_DO: {} as DurableObjectNamespace,
    DAILY_SALT_SECRET: "test-secret-with-enough-entropy",
    INGEST_ENGINE: "v1", // This fixture exercises the legacy engine.
    ...envOverrides,
  } as Env;

  return {
    object: new IngestDurableObject(state, env),
    sql,
    d1,
    state,
    getAlarmAt: () => alarmAt,
  };
}
function envelope(
  clientOverrides: Partial<TrackerClientPayload> = {},
  requestOverrides: Partial<IngestEnvelopePayload["request"]> = {},
): IngestEnvelopePayload {
  const client: TrackerClientPayload = {
    siteId: "site-1",
    kind: "pageview",
    visitId: "visit-1",
    visitorId: "visitor-1",
    timestamp: NOW - 1_000,
    startedAt: NOW - 1_000,
    pathname: "/docs",
    query: "utm_source=newsletter&utm_medium=email&utm_campaign=launch",
    hash: "#intro",
    hostname: "example.com",
    title: "Docs",
    language: "en-US",
    timezone: "America/Los_Angeles",
    screenWidth: 1440,
    screenHeight: 900,
    referrerUrl: "https://ref.example/start",
    ...clientOverrides,
  };
  return {
    request: {
      method: "POST",
      url: "https://collector.example/collect",
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "cf-connecting-ip": "203.0.113.10",
      },
      cf: {
        isEUCountry: false,
        country: "US",
        region: "California",
        regionCode: "CA",
        city: "San Francisco",
        continent: "NA",
        latitude: 37.77,
        longitude: -122.42,
        postalCode: "94105",
        metroCode: "807",
        timezone: "America/Los_Angeles",
        asOrganization: "Example ISP",
      },
      body: "",
      receivedAt: NOW,
      ...requestOverrides,
    },
    client,
    trace: {
      id: "trace-1",
      source: "test",
      acceptedAt: NOW,
    },
  };
}
function ingestRequest(body: unknown): Request {
  return new Request("https://ingest.internal/ingest", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
async function postIngest(
  object: IngestDurableObject,
  body: unknown,
): Promise<Response> {
  return object.fetch(ingestRequest(body));
}
function localRows<T extends SqlRow = SqlRow>(
  sql: SqliteSqlStorage,
  query: string,
  ...bindings: SqlBinding[]
): T[] {
  return sql.exec(query, ...bindings).toArray() as T[];
}
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("IngestDurableObject", () => {
  it("shares failed initialization, backs off, then retries at the idle boundary", async () => {
    const ctx = createTestDo();
    const initialize = vi.spyOn(
      ctx.object as unknown as { initializeEngine(): Promise<void> },
      "initializeEngine",
    );
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, r) => {
      reject = r;
    });
    initialize.mockImplementationOnce(() => pending);
    const request = () =>
      ctx.object.fetch(new Request("https://ingest.internal/no-match"));
    const a = request(),
      b = request();
    const settled = Promise.allSettled([a, b]);
    reject(new Error("injected initialization failure"));
    expect((await settled).map((r) => r.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(initialize).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 59_999);
    await expect(request()).rejects.toThrow("injected initialization failure");
    expect(initialize).toHaveBeenCalledTimes(1);
    initialize.mockRejectedValueOnce(new Error("second failure"));
    vi.setSystemTime(NOW + 60_000);
    await expect(request()).rejects.toThrow("second failure");
    expect(initialize).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 179_999);
    await expect(request()).rejects.toThrow("second failure");
    expect(initialize).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 180_000);
    expect((await request()).status).toBe(404);
    expect((await request()).status).toBe(404);
    expect(initialize).toHaveBeenCalledTimes(3);
  });

  it("records exactly one invocation AE point for each real DO fetch, alarm and WS callback", async () => {
    const points: Array<{
      indexes: string[];
      blobs: string[];
      doubles: number[];
    }> = [];
    const dataset = {
      writeDataPoint: vi.fn((point: (typeof points)[number]) =>
        points.push(point),
      ),
    } as unknown as AnalyticsEngineDataset;
    const ctx = createTestDo({ INVOCATION_METRICS: dataset });
    const response = await ctx.object.fetch(
      new Request("https://ingest.internal/no-match?id=private"),
    );
    expect(response.status).toBe(404);
    await vi.waitFor(() => expect(points).toHaveLength(1));
    expect(points[0].indexes).toEqual(["do.other:client_error"]);
    expect(JSON.stringify(points[0])).not.toContain("no-match?id=private");

    await ctx.object.alarm();
    await vi.waitFor(() => expect(points).toHaveLength(2));
    expect(points[1].indexes).toEqual(["do.alarm:ok"]);
    expect(points[1].blobs[1]).toBe("alarm");

    const socket = new FakeWebSocket();
    ctx.object.webSocketError(
      socket as unknown as WebSocket,
      new Error("private websocket error"),
    );
    await vi.waitFor(() => expect(points).toHaveLength(3));
    expect(points[2].indexes).toEqual(["do.websocket:failure"]);
    expect(points[2].blobs[11]).toBe("websocket_failed");
    expect(dataset.writeDataPoint).toHaveBeenCalledTimes(3);
  });

  it("never changes DO Alarm rejection or recovery when AE writeDataPoint throws", async () => {
    const dataset = {
      writeDataPoint: vi.fn(() => {
        throw new Error("AE unavailable");
      }),
    } as unknown as AnalyticsEngineDataset;
    const ctx = createTestDo({ INVOCATION_METRICS: dataset });
    const original = new Error("maintenance must be retried");
    vi.spyOn(ctx.object as any, "runMaintenance").mockRejectedValue(original);
    vi.spyOn(ctx.object as any, "reconcileAlarm").mockResolvedValue(undefined);
    await expect(
      ctx.object.alarm({ retryCount: 2, isRetry: true }),
    ).rejects.toBe(original);
    await vi.waitFor(() =>
      expect(dataset.writeDataPoint).toHaveBeenCalledTimes(1),
    );
    expect(console.error).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "do",
        trigger: "alarm",
      }),
    );
  });

  it("exports a durable object class and rejects unknown or invalid request routes", async () => {
    const ctx = createTestDo({ ADMIN_WS_TOKEN: "secret-token" });

    const bufferStoreContext = (
      ctx.object as unknown as {
        bufferStoreContext: () => {
          sqlAll: <T>(query: string, ...bindings: SqlBinding[]) => T[];
        };
      }
    ).bufferStoreContext();
    expect(
      bufferStoreContext.sqlAll<{ value: number }>("SELECT 1 AS value"),
    ).toEqual([{ value: 1 }]);
    expect(
      (
        ctx.object as unknown as {
          sqlRun: (query: string, ...bindings: SqlBinding[]) => number;
        }
      ).sqlRun("UPDATE buffered_visits SET dirty = dirty WHERE 0"),
    ).toBe(0);
    await (
      ctx.object as unknown as {
        advanceWaitingCustomEvents: (
          siteId: string,
          visitId: string,
        ) => Promise<void>;
      }
    ).advanceWaitingCustomEvents("site-1", "missing-visit");

    expect(IngestDurableObject).toBeTypeOf("function");

    const missing = await ctx.object.fetch(
      new Request("https://ingest.internal/nope"),
    );
    expect(missing.status).toBe(404);
    await expect(missing.text()).resolves.toBe("Not Found");

    const getIngest = await ctx.object.fetch(
      new Request("https://ingest.internal/ingest"),
    );
    expect(getIngest.status).toBe(404);

    const reconcile = await ctx.object.fetch(
      new Request("https://ingest.internal/reconcile", { method: "POST" }),
    );
    expect(reconcile.status).toBe(200);
    await expect(reconcile.json()).resolves.toEqual({ ok: true });

    const badWsUpgrade = await ctx.object.fetch(
      new Request("https://ingest.internal/ws"),
    );
    expect(badWsUpgrade.status).toBe(426);
    for (const until of [
      undefined,
      String(NOW),
      String(NOW + REALTIME_LEASE_MAX_MS + 6000),
      "not-a-number",
    ]) {
      const headers = new Headers({
        Upgrade: "websocket",
        [REALTIME_USER_HEADER]: "user-1",
      });
      if (until !== undefined) headers.set(REALTIME_LEASE_HEADER, until);
      const denied = await ctx.object.fetch(
        new Request("https://ingest.internal/ws", { headers }),
      );
      expect(denied.status).toBe(401);
    }

    // WebSocket upgrade requires WebSocketPair to be defined
    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    class TestWebSocketPair {
      constructor() {
        return [client, server];
      }
    }
    const RealResponse = globalThis.Response;
    vi.stubGlobal("WebSocketPair", TestWebSocketPair);
    vi.stubGlobal("Response", FakeUpgradeResponse);

    try {
      const wsUpgrade = await ctx.object.fetch({
        url: "https://ingest.internal/ws?token=wrong",
        method: "GET",
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "upgrade"
              ? "websocket"
              : name.toLowerCase() === REALTIME_LEASE_HEADER
                ? String(Date.now() + REALTIME_LEASE_MAX_MS)
                : name.toLowerCase() === REALTIME_USER_HEADER
                  ? "user-1"
                  : null,
        },
      } as unknown as Request);
      // The untrusted query token is irrelevant; the Worker-issued lease authorizes the upgrade.
      expect(wsUpgrade.status).toBe(101);
    } finally {
      vi.stubGlobal("Response", RealResponse);
    }
  });

  it("invalidates only the target user's attachments even when socket close fails", async () => {
    const ctx = createTestDo();
    const attach = (userId: string) => {
      const socket = new FakeWebSocket();
      socket.serializeAttachment({
        version: WEBSOCKET_ATTACHMENT_VERSION,
        connectedAtMs: NOW,
        leaseUntilMs: NOW + 60000,
        userId,
      });
      ctx.state.acceptWebSocket(socket as unknown as WebSocket);
      return socket;
    };
    const target = attach("member-1"),
      failed = attach("member-1"),
      other = attach("member-2");
    failed.failClose = true;
    const targetClose = vi.spyOn(target, "close");
    const failedClose = vi.spyOn(failed, "close");
    expect(readWebSocketLease(failed as unknown as WebSocket)).toBe(
      NOW + 60000,
    );
    const request = new Request("https://ingest.internal/realtime-revoke", {
      method: "POST",
      headers: { [REALTIME_USER_HEADER]: "member-1" },
    });
    const response = await ctx.object.fetch(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, revoked: 1, failed: 1 });
    expect(target.closed).toBe(true);
    expect(targetClose).toHaveBeenCalledWith(4003, "Authorization changed");
    expect(failedClose).toHaveBeenCalledWith(4003, "Authorization changed");
    expect(other.closed).toBe(false);
    expect(failed.deserializeAttachment()).toMatchObject({ leaseUntilMs: 0 });
    expect(readWebSocketLease(failed as unknown as WebSocket)).toBe(0);
    const recovered = new FakeWebSocket();
    recovered.serializeAttachment(failed.deserializeAttachment());
    expect(readWebSocketLease(recovered as unknown as WebSocket)).toBe(0);
    await postIngest(ctx.object, envelope({ visitId: "revocation-traffic" }));
    expect(target.sent).toEqual([
      JSON.stringify({ type: "authorization-revoked" }),
    ]);
    expect(failed.sent).toEqual(target.sent);
    expect(other.sent).toHaveLength(1);
    const missing = await ctx.object.fetch(
      new Request("https://ingest.internal/realtime-revoke", {
        method: "POST",
      }),
    );
    expect(missing.status).toBe(400);
  });
  it("refreshes only the requesting compact socket, with persisted cooldown and no SQL on denied requests", async () => {
    const ctx = createTestDo();
    await ctx.object.fetch(new Request("https://ingest.internal/active"));
    const attach = (fields: Record<string, unknown> = {}) => {
      const socket = new FakeWebSocket();
      socket.serializeAttachment({
        version: WEBSOCKET_ATTACHMENT_VERSION,
        connectedAtMs: NOW - 60_000,
        leaseUntilMs: NOW + 120_000,
        userId: "user-1",
        lastSnapshotAtMs: NOW - 30_000,
        ...fields,
      });
      ctx.state.acceptWebSocket(socket as unknown as WebSocket);
      return socket;
    };
    const requester = attach(),
      other = attach(),
      legacy = attach({ lastSnapshotAtMs: undefined }),
      expired = attach({ leaseUntilMs: NOW });
    const sql = vi.spyOn(ctx.sql, "exec");
    const request = (
      socket: FakeWebSocket,
      message = REALTIME_REFRESH_SNAPSHOT,
    ) => ctx.object.webSocketMessage(socket as unknown as WebSocket, message);
    await request(legacy);
    await request(expired);
    await request(other, "ignored");
    expect(sql).not.toHaveBeenCalled();
    await request(requester);
    expect(sql).toHaveBeenCalledTimes(2);
    expect(requester.sent).toHaveLength(1);
    expect(JSON.parse(requester.sent[0]!).data.encoding).toBe("compact-v1");
    expect(other.sent).toHaveLength(0);
    expect(requester.deserializeAttachment()).toMatchObject({
      lastSnapshotAtMs: NOW,
    });
    const recovered = attach(
      requester.deserializeAttachment() as Record<string, unknown>,
    );
    await request(requester);
    await request(recovered);
    expect(sql).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 30_000);
    await request(recovered);
    expect(sql).toHaveBeenCalledTimes(4);
    expect(recovered.sent).toHaveLength(1);
    const revoked = await ctx.object.fetch(
      new Request("https://ingest.internal/realtime-revoke", {
        method: "POST",
        headers: { [REALTIME_USER_HEADER]: "user-1" },
      }),
    );
    expect(revoked.status).toBe(200);
    vi.setSystemTime(NOW + 60_000);
    await request(recovered);
    expect(sql).toHaveBeenCalledTimes(4);
    expect(ctx.getAlarmAt()).toBeNull();
  });
  it("records a failed explicit snapshot refresh without retrying SQL or notifying other sockets", async () => {
    const points: Array<{
      indexes: string[];
      blobs: string[];
      doubles: number[];
    }> = [];
    const ctx = createTestDo({
      INVOCATION_METRICS: {
        writeDataPoint: vi.fn((point: (typeof points)[number]) =>
          points.push(point),
        ),
      } as unknown as AnalyticsEngineDataset,
    });
    const waitUntil = vi.fn();
    Object.assign(ctx.state, { waitUntil });
    await ctx.object.fetch(new Request("https://ingest.internal/active"));
    await vi.waitFor(() => expect(points).toHaveLength(1));
    waitUntil.mockClear();
    const attach = () => {
      const socket = new FakeWebSocket();
      socket.serializeAttachment({
        version: WEBSOCKET_ATTACHMENT_VERSION,
        connectedAtMs: NOW - 60_000,
        leaseUntilMs: NOW + 120_000,
        userId: "user-1",
        lastSnapshotAtMs: NOW - 30_000,
      });
      ctx.state.acceptWebSocket(socket as unknown as WebSocket);
      return socket;
    };
    const requester = attach();
    const other = attach();
    const sql = vi.spyOn(ctx.sql, "exec");
    sql.mockImplementationOnce(() => {
      throw new Error("snapshot read failed");
    });
    const refresh = () =>
      ctx.object.webSocketMessage(
        requester as unknown as WebSocket,
        REALTIME_REFRESH_SNAPSHOT,
      );
    await expect(refresh()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(points).toHaveLength(2));
    expect(points[1]!.doubles[17]).toBe(500);
    expect(waitUntil).toHaveBeenCalled();
    expect(requester.sent).toHaveLength(0);
    expect(other.sent).toHaveLength(0);
    const callsAfterFailure = sql.mock.calls.length;
    expect(callsAfterFailure).toBeGreaterThan(0);
    await refresh();
    expect(sql).toHaveBeenCalledTimes(callsAfterFailure);
    expect(points).toHaveLength(2);
    expect(ctx.getAlarmAt()).toBeNull();
  });
  it("uses snapshot defaults and accepts authenticated websocket upgrades", async () => {
    const ctx = createTestDo({ ADMIN_WS_TOKEN: "secret-token" });

    const snapshot = await ctx.object.fetch(
      new Request("https://ingest.internal/snapshot"),
    );
    expect(snapshot.status).toBe(200);
    await expect(snapshot.json()).resolves.toMatchObject({
      ok: true,
      buffered: 0,
      events: [],
    });

    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    class AuthenticatedWebSocketPair {
      constructor() {
        return [client, server];
      }
    }
    const RealResponse = globalThis.Response;
    vi.stubGlobal("WebSocketPair", AuthenticatedWebSocketPair);
    vi.stubGlobal("Response", FakeUpgradeResponse);

    try {
      const upgrade = await ctx.object.fetch({
        url: "https://ingest.internal/ws?token=secret-token",
        method: "GET",
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "upgrade"
              ? "websocket"
              : name.toLowerCase() === REALTIME_LEASE_HEADER
                ? String(Date.now() + REALTIME_LEASE_MAX_MS)
                : name.toLowerCase() === REALTIME_USER_HEADER
                  ? "user-1"
                  : null,
        },
      } as unknown as Request);

      expect(upgrade.status).toBe(101);
      expect(server.accepted).toBe(true);
      expect(upgrade.webSocket).toBe(client);
    } finally {
      vi.stubGlobal("Response", RealResponse);
    }
  });

  it("configures websocket auto responses when supported by the runtime", () => {
    class AutoResponsePair {
      constructor(
        readonly request: string,
        readonly response: string,
      ) {}
    }
    vi.stubGlobal("WebSocketRequestResponsePair", AutoResponsePair);

    const ctx = createTestDo();
    expect(
      (
        ctx.state as unknown as {
          setWebSocketAutoResponse: ReturnType<typeof vi.fn>;
        }
      ).setWebSocketAutoResponse,
    ).toHaveBeenCalledOnce();
    expect(
      (
        (
          ctx.state as unknown as {
            setWebSocketAutoResponse: ReturnType<typeof vi.fn>;
          }
        ).setWebSocketAutoResponse.mock.calls[0]?.[0] as AutoResponsePair
      ).request,
    ).toBe("ping");
  });

  it("normalizes invalid websocket close codes and tolerates close failures", () => {
    const ctx = createTestDo();
    const socket = new FakeWebSocket();
    socket.failClose = true;

    expect(() =>
      ctx.object.webSocketClose(
        socket as unknown as WebSocket,
        1004,
        "invalid-code",
        false,
      ),
    ).not.toThrow();
  });

  it("caches aggregate-only realtime widget responses for fifteen seconds", async () => {
    const ctx = createTestDo();
    await postIngest(
      ctx.object,
      envelope({
        visitId: "widget-v1",
        visitorId: "private-widget-visitor",
        timestamp: NOW,
        startedAt: NOW,
      }),
    );
    const sql = vi.spyOn(ctx.sql, "exec");
    const read = () =>
      ctx.object.fetch(new Request("https://ingest.internal/widget-realtime"));
    const first = await read();
    expect(first.status).toBe(200);
    const data = await first.json();
    expect(data).toMatchObject({
      ok: true,
      sampledAt: NOW,
      activeNow: 1,
      countries: [],
      pages: [],
    });
    expect(JSON.stringify(data)).not.toContain("private-widget-visitor");
    expect(sql).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 14999);
    expect(await (await read()).json()).toEqual(data);
    expect(sql).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 15000);
    expect(await (await read()).json()).toMatchObject({
      sampledAt: NOW + 15000,
      activeNow: 1,
    });
    expect(sql).toHaveBeenCalledTimes(4);
  });
  it("reports active visitors from the active endpoint", async () => {
    const ctx = createTestDo();
    await postIngest(ctx.object, envelope({ timestamp: NOW, startedAt: NOW }));

    const response = await ctx.object.fetch(
      new Request("https://ingest.internal/active"),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, activeNow: 1 });
  });

  it("records direct Durable Object SQL calls in the request invocation", async () => {
    const ctx = createTestDo();

    const response = await ctx.object.fetch(
      new Request("https://ingest.internal/snapshot"),
    );

    expect(response.status).toBe(200);
    expect(console.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: "do",
        request: expect.objectContaining({ route: "/snapshot", status: 200 }),
        performance: expect.objectContaining({
          doSqlStatements: expect.any(Number),
        }),
        logs: expect.arrayContaining([
          expect.objectContaining({ message: "do_sql.all.started" }),
          expect.objectContaining({ message: "do_sql.all.completed" }),
        ]),
      }),
    );
  });

  it("emits a separate websocket lifecycle record after the upgrade response", async () => {
    const ctx = createTestDo();
    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    class LifecycleWebSocketPair {
      constructor() {
        return [client, server];
      }
    }
    const RealResponse = globalThis.Response;
    vi.stubGlobal("WebSocketPair", LifecycleWebSocketPair);
    vi.stubGlobal("Response", FakeUpgradeResponse);

    try {
      const response = await ctx.object.fetch({
        url: "https://ingest.internal/ws",
        method: "GET",
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "upgrade"
              ? "websocket"
              : name.toLowerCase() === REALTIME_LEASE_HEADER
                ? String(Date.now() + REALTIME_LEASE_MAX_MS)
                : name.toLowerCase() === REALTIME_USER_HEADER
                  ? "user-1"
                  : null,
        },
      } as unknown as Request);
      expect(response.status).toBe(101);

      ctx.object.webSocketMessage(
        server as unknown as WebSocket,
        "ignored-client-message",
      );
      ctx.object.webSocketClose(server as unknown as WebSocket, 1000, "", true);

      expect(console.log).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source: "do",
          trigger: "websocket",
          request: {
            route: "/ws",
            method: "WEBSOCKET",
            status: 101,
            outcome: "ok",
          },
          performance: expect.objectContaining({
            webSocketDurationMs: expect.any(Number),
          }),
          logs: [
            expect.objectContaining({
              message: "do.websocket.closed",
              data: { code: 1000 },
            }),
          ],
        }),
      );
    } finally {
      vi.stubGlobal("Response", RealResponse);
    }
  });

  it("returns bad request for malformed JSON and ignores invalid normalized payloads", async () => {
    const ctx = createTestDo();

    const badJson = await postIngest(ctx.object, "{not-json");
    expect(badJson.status).toBe(400);
    await expect(badJson.text()).resolves.toBe("Bad Request");

    const missingSite = await postIngest(ctx.object, envelope({ siteId: "" }));
    expect(missingSite.status).toBe(202);
    await expect(missingSite.text()).resolves.toBe("ignored:missing_site_id");

    const missingHostname = await postIngest(
      ctx.object,
      envelope({ hostname: "" }),
    );
    expect(missingHostname.status).toBe(202);
    await expect(missingHostname.text()).resolves.toBe(
      "ignored:missing_hostname",
    );

    const unsupportedKind = await postIngest(
      ctx.object,
      envelope({ kind: "not_supported" as TrackerClientPayload["kind"] }),
    );
    expect(unsupportedKind.status).toBe(202);
    await expect(unsupportedKind.text()).resolves.toBe(
      "ignored:unsupported_kind",
    );

    expect(
      localRows<{ count: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS count FROM buffered_visits",
      )[0]?.count,
    ).toBe(0);
  });

  it("buffers pageviews, normalizes context, exposes snapshots, and reports diagnostics", async () => {
    const ctx = createTestDo();

    const response = await postIngest(ctx.object, envelope());

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("ok");
    expect(ctx.getAlarmAt()).toBe(NOW + 60_000);

    const [visit] = localRows<{
      visit_id: string;
      session_id: string;
      status: string;
      pathname: string;
      query_string: string;
      hash_fragment: string;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      referrer_host: string;
      screen_width: number;
      screen_height: number;
      dirty: number;
    }>(
      ctx.sql,
      `
        SELECT visit_id, status, pathname, query_string, hash_fragment,
               session_id, utm_source, utm_medium, utm_campaign, referrer_host,
               screen_width, screen_height, dirty
        FROM buffered_visits
      `,
    );
    expect(visit).toMatchObject({
      visit_id: "visit-1",
      status: "open",
      pathname: "/docs",
      query_string:
        "utm_source=newsletter&utm_medium=email&utm_campaign=launch",
      hash_fragment: "#intro",
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "launch",
      referrer_host: "ref.example",
      screen_width: 1440,
      screen_height: 900,
      dirty: 1,
    });

    const snapshot = await ctx.object.fetch(
      new Request(
        `https://ingest.internal/snapshot?from=0&to=${NOW}&limit=25.9`,
      ),
    );
    expect(snapshot.status).toBe(200);
    await expect(snapshot.json()).resolves.toMatchObject({
      ok: true,
      buffered: 0,
      events: [
        {
          id: "visit-1",
          eventType: "visit",
          visitId: "visit-1",
          sessionId: visit.session_id,
          pathname: "/docs",
          hostname: "example.com",
          visitorId: "visitor-1",
          screenWidth: 1440,
          screenHeight: 900,
        },
      ],
    });

    const diagnostic = await ctx.object.fetch(
      new Request("https://ingest.internal/diagnostic"),
    );
    expect(diagnostic.status).toBe(200);
    await expect(diagnostic.json()).resolves.toMatchObject({
      ok: true,
      snapshotAt: NOW,
      visits: {
        total: 1,
        byStatus: { open: 1 },
        open: { total: 1, stale: 0, timedOut: 0, hardAged: 0 },
        dirty: { total: 1, stuck: 0, maxFlushAttempts: 0 },
      },
      customEvents: {
        total: 0,
        dirty: 0,
      },
      alarm: {
        scheduledAt: NOW + 60_000,
        nextDueAt: NOW + 60_000,
        nextDueKind: "flush",
        nextDueEntity: "visit",
      },
    });
  });

  it("derives privacy-preserving visitor IDs for EU or missing visitor payloads", async () => {
    const ctx = createTestDo();

    const response = await postIngest(
      ctx.object,
      envelope(
        { visitorId: "" },
        {
          cf: {
            isEUCountry: true,
            country: "DE",
          },
        },
      ),
    );

    expect(response.status).toBe(202);
    const [visit] = localRows<{ visitor_id: string; is_eu: number }>(
      ctx.sql,
      "SELECT visitor_id, is_eu FROM buffered_visits WHERE visit_id = ?",
      "visit-1",
    );
    expect(visit?.is_eu).toBe(1);
    expect(visit?.visitor_id).toMatch(/^[0-9a-f]{64}$/);
    expect(visit?.visitor_id).not.toBe("visitor-1");
  });

  it("closes previous pageviews, handles leave events, and attaches performance metrics", async () => {
    const ctx = createTestDo();
    const durationSocket = new FakeWebSocket();
    ctx.state.acceptWebSocket(durationSocket as unknown as WebSocket);
    const { rememberWebSocketLease } = await import("../websocket-support");
    rememberWebSocketLease(
      durationSocket as unknown as WebSocket,
      NOW + 60_000,
    );

    await postIngest(
      ctx.object,
      envelope({
        visitId: "visit-1",
        startedAt: NOW - 20_000,
        timestamp: NOW - 20_000,
        pathname: "/first",
      }),
    );
    vi.spyOn(
      ctx.object as unknown as {
        readTrafficVisitSnapshot: (...args: string[]) => unknown;
      },
      "readTrafficVisitSnapshot",
    ).mockReturnValue(null);
    await postIngest(
      ctx.object,
      envelope({
        visitId: "visit-2",
        navigation: "route",
        startedAt: NOW - 10_000,
        timestamp: NOW - 10_000,
        pathname: "/second",
        referrerUrl: "https://example.com/first",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "visit-2",
        performanceVisitId: "visit-2",
        timestamp: NOW - 5_000,
        durationMs: 4_567.8,
        performance: {
          ttfb: 1.23456,
          fcp: -1,
          lcp: 2500,
          cls: 0.12345,
          inp: 99.9999,
        },
      }),
    );

    const rows = localRows<{
      visit_id: string;
      status: string;
      ended_at: number | null;
      duration_ms: number | null;
      duration_source: string | null;
      perf_ttfb_ms: number | null;
      perf_fcp_ms: number | null;
      perf_lcp_ms: number | null;
      perf_cls: number | null;
      perf_inp_ms: number | null;
    }>(
      ctx.sql,
      `
        SELECT visit_id, status, ended_at, duration_ms, duration_source,
               perf_ttfb_ms, perf_fcp_ms, perf_lcp_ms, perf_cls, perf_inp_ms
        FROM buffered_visits
        ORDER BY visit_id
      `,
    );

    expect(rows).toMatchObject([
      {
        visit_id: "visit-1",
        status: "complete",
        ended_at: NOW - 10_000,
        duration_ms: 10_000,
        duration_source: "server",
      },
      {
        visit_id: "visit-2",
        status: "complete",
        ended_at: NOW - 5_000,
        duration_ms: 5000,
        duration_source: "server",
        perf_ttfb_ms: 1.235,
        perf_fcp_ms: null,
        perf_lcp_ms: 2500,
        perf_cls: 0.123,
        perf_inp_ms: 100,
      },
    ]);

    const finalized = () =>
      durationSocket.sent
        .map((payload) => JSON.parse(payload))
        .filter((message) => message.type === "duration-finalized-v1");
    expect(finalized()).toEqual([
      {
        type: "duration-finalized-v1",
        data: ["visit-1", NOW - 20_000, 10_000],
      },
      { type: "duration-finalized-v1", data: ["visit-2", NOW - 10_000, 5_000] },
    ]);
    const beforeDuplicateLeave = localRows<{ buffer_revision: number }>(
      ctx.sql,
      "SELECT buffer_revision FROM buffered_visits WHERE visit_id = ?",
      "visit-2",
    )[0];
    await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "visit-2",
        performanceVisitId: "visit-2",
        timestamp: NOW - 5_000,
        durationMs: 4_567.8,
        performance: {
          ttfb: 1.23456,
          fcp: -1,
          lcp: 2500,
          cls: 0.12345,
          inp: 99.9999,
        },
      }),
    );
    expect(finalized()).toHaveLength(2);
    expect(
      localRows<{ buffer_revision: number }>(
        ctx.sql,
        "SELECT buffer_revision FROM buffered_visits WHERE visit_id = ?",
        "visit-2",
      )[0],
    ).toEqual(beforeDuplicateLeave);
  });

  it("reuses server sessions across browser contexts without closing other tabs", async () => {
    const ctx = createTestDo();

    await postIngest(
      ctx.object,
      envelope({
        visitId: "tab-a-visit",
        startedAt: NOW - 20_000,
        timestamp: NOW - 20_000,
        pathname: "/tab-a",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "tab-b-visit",
        startedAt: NOW - 10_000,
        timestamp: NOW - 10_000,
        pathname: "/tab-b",
      }),
    );

    const rows = localRows<{
      visit_id: string;
      session_id: string;
      status: string;
    }>(
      ctx.sql,
      `
        SELECT visit_id, session_id, status
        FROM buffered_visits
        ORDER BY visit_id
      `,
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]?.session_id).toBe(rows[1]?.session_id);
    expect(rows).toMatchObject([
      {
        visit_id: "tab-a-visit",
        status: "open",
      },
      {
        visit_id: "tab-b-visit",
        status: "open",
      },
    ]);
  });

  it("closes the matching route referrer instead of another active tab", async () => {
    const ctx = createTestDo();

    await postIngest(
      ctx.object,
      envelope({
        visitId: "tab-a-visit",
        startedAt: NOW - 30_000,
        timestamp: NOW - 30_000,
        pathname: "/tab-a",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "tab-b-visit",
        startedAt: NOW - 10_000,
        timestamp: NOW - 10_000,
        pathname: "/tab-b",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "tab-a-next",
        navigation: "route",
        startedAt: NOW - 5_000,
        timestamp: NOW - 5_000,
        pathname: "/tab-a/next",
        referrerUrl: "https://example.com/tab-a",
      }),
    );

    const rows = localRows<{
      visit_id: string;
      status: string;
      ended_at: number | null;
      duration_ms: number | null;
    }>(
      ctx.sql,
      `
        SELECT visit_id, status, ended_at, duration_ms
        FROM buffered_visits
        ORDER BY visit_id
      `,
    );

    expect(rows).toMatchObject([
      {
        visit_id: "tab-a-next",
        status: "open",
      },
      {
        visit_id: "tab-a-visit",
        status: "complete",
        ended_at: NOW - 5_000,
        duration_ms: 25_000,
      },
      {
        visit_id: "tab-b-visit",
        status: "open",
      },
    ]);
  });

  it("starts a new server session after the configured inactivity window", async () => {
    const ctx = createTestDo({ SESSION_WINDOW_MINUTES: "1" });

    await postIngest(
      ctx.object,
      envelope(
        {
          visitId: "old-visit",
          startedAt: NOW - 120_000,
          timestamp: NOW - 120_000,
          pathname: "/old",
        },
        { receivedAt: NOW - 120_000 },
      ),
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "new-visit",
        startedAt: NOW,
        timestamp: NOW,
        pathname: "/new",
      }),
    );

    const rows = localRows<{ session_id: string }>(
      ctx.sql,
      `
        SELECT session_id
        FROM buffered_visits
        ORDER BY visit_id
      `,
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]?.session_id).not.toBe(rows[1]?.session_id);
  });

  it("writes pageview facts and emits one session-ended fact at expiry", async () => {
    const points: AnalyticsEnginePoint[] = [];
    const writeDataPoint = vi.fn((point: AnalyticsEnginePoint) => {
      points.push(point);
    });
    const ctx = createTestDo({
      SESSION_WINDOW_MINUTES: "1",
      TRAFFIC_ANALYTICS: { writeDataPoint },
    });

    await postIngest(
      ctx.object,
      envelope({
        visitId: "session-page-1",
        startedAt: NOW - 10_000,
        timestamp: NOW - 10_000,
        pathname: "/first",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "session-page-2",
        startedAt: NOW,
        timestamp: NOW,
        pathname: "/second",
      }),
    );

    expect(
      localRows<{ page_count: number }>(
        ctx.sql,
        "SELECT page_count FROM analytics_sessions WHERE session_id = ?",
        localRows<{ session_id: string }>(
          ctx.sql,
          "SELECT session_id FROM buffered_visits WHERE visit_id = ?",
          "session-page-2",
        )[0]?.session_id,
      )[0]?.page_count,
    ).toBe(2);
    expect(points.map((point) => point.doubles[0])).toEqual([1, 1]);
    expect(points.map((point) => point.doubles[6])).toEqual([1, 2]);

    vi.setSystemTime(NOW + 60_001);
    await ctx.object.alarm();

    expect(points.map((point) => point.doubles[0])).toEqual([1, 1, 3]);
    expect(points[2]?.doubles[7]).toBe(2);
    expect(
      localRows<{ sessions: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS sessions FROM analytics_sessions",
      )[0]?.sessions,
    ).toBe(0);

    await ctx.object.alarm();
    expect(points.map((point) => point.doubles[0])).toEqual([1, 1, 3]);
  });

  it("keeps hidden visits pending and lets pagehide override within the grace window", async () => {
    const ctx = createTestDo();

    await postIngest(
      ctx.object,
      envelope({
        visitId: "hidden-visit",
        startedAt: NOW - 20_000,
        timestamp: NOW - 20_000,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "hidden-visit",
        visibilityState: "hidden",
        timestamp: NOW - 10_000,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "hidden-visit",
        visibilityState: "hidden",
        timestamp: NOW - 9_000,
      }),
    );

    expect(
      localRows<{ status: string; hidden_at: number | null }>(
        ctx.sql,
        "SELECT status, hidden_at FROM buffered_visits WHERE visit_id = ?",
        "hidden-visit",
      )[0],
    ).toEqual({ status: "hidden_pending", hidden_at: NOW - 10_000 });

    const beforeDuplicateVisibility = localRows<{
      last_activity_at: number;
      buffer_revision: number;
    }>(
      ctx.sql,
      "SELECT last_activity_at, buffer_revision FROM buffered_visits WHERE visit_id = ?",
      "hidden-visit",
    )[0];
    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "hidden-visit",
        visibilityState: "hidden",
        timestamp: NOW - 9_000,
      }),
    );
    expect(
      localRows<{ last_activity_at: number; buffer_revision: number }>(
        ctx.sql,
        "SELECT last_activity_at, buffer_revision FROM buffered_visits WHERE visit_id = ?",
        "hidden-visit",
      )[0],
    ).toEqual(beforeDuplicateVisibility);

    await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "hidden-visit",
        timestamp: NOW,
        durationMs: 20_000,
      }),
    );

    expect(
      localRows<{
        status: string;
        hidden_at: number | null;
        ended_at: number | null;
        duration_ms: number | null;
        duration_source: string | null;
        exit_reason: string | null;
      }>(
        ctx.sql,
        `SELECT status, hidden_at, ended_at, duration_ms, duration_source, exit_reason
         FROM buffered_visits
         WHERE visit_id = ?`,
        "hidden-visit",
      )[0],
    ).toEqual({
      status: "complete",
      hidden_at: null,
      ended_at: NOW,
      duration_ms: 20_000,
      duration_source: "server",
      exit_reason: "pagehide",
    });
  });

  it("skips visibility broadcasts when the visit context is unavailable", async () => {
    const ctx = createTestDo();
    const object = ctx.object as unknown as {
      pushVisibilityRealtimeRecord(record: {
        siteId: string;
        visitId: string;
        eventAt: number;
        visibilityState: "hidden" | "visible";
        traceId: string;
        receivedAt: number;
      }): Promise<void>;
    };

    await expect(
      object.pushVisibilityRealtimeRecord({
        siteId: "site-1",
        visitId: "missing-visit",
        eventAt: NOW,
        visibilityState: "hidden",
        traceId: "trace-missing",
        receivedAt: NOW,
      }),
    ).resolves.toBeUndefined();
  });

  it("does not regress activity for an out-of-order legacy hidden visit", async () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "legacy-hidden-visit",
      status: "hidden_pending",
      hidden_at: null,
      last_activity_at: NOW,
    });

    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "legacy-hidden-visit",
        visibilityState: "hidden",
        timestamp: NOW - 1_000,
      }),
    );

    expect(
      localRows<{
        status: string;
        hidden_at: number | null;
        last_activity_at: number;
      }>(
        ctx.sql,
        "SELECT status, hidden_at, last_activity_at FROM buffered_visits WHERE visit_id = ?",
        "legacy-hidden-visit",
      )[0],
    ).toEqual({
      status: "hidden_pending",
      hidden_at: null,
      last_activity_at: NOW,
    });
  });

  it("finalizes stale hidden visits at hidden_at during flush", async () => {
    const ctx = createTestDo();
    const durationSocket = new FakeWebSocket();
    ctx.state.acceptWebSocket(durationSocket as unknown as WebSocket);
    const { rememberWebSocketLease } = await import("../websocket-support");
    rememberWebSocketLease(
      durationSocket as unknown as WebSocket,
      NOW + 60_000,
    );
    const startedAt = NOW - 40 * 60 * 1000;
    const hiddenAt = NOW - RECENT_EVENT_RETENTION_MS - 60_000;

    await postIngest(
      ctx.object,
      envelope(
        {
          visitId: "hidden-timeout-visit",
          startedAt,
          timestamp: startedAt,
        },
        { receivedAt: startedAt },
      ),
    );
    await postIngest(
      ctx.object,
      envelope(
        {
          kind: "visibility",
          visitId: "hidden-timeout-visit",
          visibilityState: "hidden",
          timestamp: hiddenAt,
        },
        { receivedAt: hiddenAt },
      ),
    );

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(
      durationSocket.sent
        .map((payload) => JSON.parse(payload))
        .filter((message) => message.type === "duration-finalized-v1"),
    ).toEqual([
      {
        type: "duration-finalized-v1",
        data: ["hidden-timeout-visit", startedAt, hiddenAt - startedAt],
      },
    ]);
    expect(flush.status).toBe(200);
    expect(
      ctx.d1.all<{
        status: string;
        ended_at: number | null;
        duration_ms: number | null;
        duration_source: string | null;
        exit_reason: string | null;
      }>(
        `SELECT status, ended_at, duration_ms, duration_source, exit_reason
         FROM visits
         WHERE visit_id = ?`,
        "hidden-timeout-visit",
      )[0],
    ).toEqual({
      status: "complete",
      ended_at: hiddenAt,
      duration_ms: hiddenAt - startedAt,
      duration_source: "hidden",
      exit_reason: "hidden_timeout",
    });
    expect(
      localRows<{ status: string; dirty: number }>(
        ctx.sql,
        "SELECT status, dirty FROM buffered_visits WHERE visit_id = ?",
        "hidden-timeout-visit",
      )[0],
    ).toEqual({ status: "complete", dirty: 0 });
  });

  it("updates only the current buffered visit and preserves the persisted fallback", async () => {
    const ctx = createTestDo();

    await postIngest(ctx.object, envelope());
    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        eventId: "event-1",
        eventName: "Signup Clicked",
        eventData: { plan: "pro" },
        sequence: 1,
      }),
    );
    const currentSessionId =
      localRows<{ session_id: string }>(
        ctx.sql,
        "SELECT session_id FROM buffered_visits WHERE visit_id = ?",
        "visit-1",
      )[0]?.session_id ?? "";
    insertBufferedVisit(ctx.sql, {
      visit_id: "prior-visit",
      session_id: currentSessionId,
      started_at: NOW - 3_000,
      last_activity_at: NOW - 3_000,
    });
    ctx.d1.prepare.mockClear();

    await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        userId: "user-1",
        userName: "Ada",
      }),
    );

    const beforeDuplicateIdentify = localRows<{
      visitRevision: number;
      eventRevision: number;
    }>(
      ctx.sql,
      `
        SELECT
          (SELECT buffer_revision FROM buffered_visits WHERE visit_id = ?) AS visitRevision,
          (SELECT buffer_revision FROM buffered_custom_events WHERE event_id = ?) AS eventRevision
      `,
      "visit-1",
      "event-1",
    )[0];
    await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        userId: "user-1",
        userName: "Ada",
      }),
    );
    expect(
      localRows<{ visitRevision: number; eventRevision: number }>(
        ctx.sql,
        `
          SELECT
            (SELECT buffer_revision FROM buffered_visits WHERE visit_id = ?) AS visitRevision,
            (SELECT buffer_revision FROM buffered_custom_events WHERE event_id = ?) AS eventRevision
        `,
        "visit-1",
        "event-1",
      )[0],
    ).toEqual(beforeDuplicateIdentify);

    const [bufferedVisit] = localRows<{ user_id: string; user_name: string }>(
      ctx.sql,
      "SELECT user_id, user_name FROM buffered_visits WHERE visit_id = ?",
      "visit-1",
    );
    const [bufferedEvent] = localRows<{ user_id: string }>(
      ctx.sql,
      "SELECT user_id FROM buffered_custom_events WHERE event_id = ?",
      "event-1",
    );
    expect(bufferedVisit).toEqual({ user_id: "user-1", user_name: "Ada" });
    expect(bufferedEvent).toEqual({ user_id: "" });
    expect(
      localRows<{ user_id: string; user_name: string }>(
        ctx.sql,
        "SELECT user_id, user_name FROM buffered_visits WHERE visit_id = ?",
        "prior-visit",
      )[0],
    ).toEqual({ user_id: "", user_name: "" });

    ctx.d1.insertVisit({ visit_id: "persisted-visit", user_id: "" });
    const persistedIdentify = await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        visitId: "persisted-visit",
        userId: "persisted-user",
        userName: "Grace",
      }),
    );
    expect(persistedIdentify.status).toBe(202);

    expect(
      ctx.d1.all<{ user_id: string; user_name: string }>(
        "SELECT user_id, user_name FROM visits WHERE visit_id = ?",
        "persisted-visit",
      )[0],
    ).toEqual({ user_id: "persisted-user", user_name: "Grace" });
    const persistedQueries = ctx.d1.prepare.mock.calls.map(([query]) =>
      String(query),
    );
    expect(
      persistedQueries.some(
        (query) =>
          query.includes("session_id AS sessionId") &&
          query.includes("visitor_id AS visitorId"),
      ),
    ).toBe(true);
  });

  it("buffers custom events waiting for a visit, rejects invalid data, and flushes event JSON paths", async () => {
    const ctx = createTestDo();

    const waiting = await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        visitId: "visit-1",
        eventId: "event-waiting",
        eventName: "Checkout Started",
        eventData: { cart: { total: 42, currency: "USD" } },
        sequence: 1,
      }),
    );
    expect(waiting.status).toBe(202);
    await expect(waiting.text()).resolves.toBe("ignored:waiting_for_visit");
    expect(ctx.getAlarmAt()).toBe(NOW + 60_000);
    expect(
      localRows<{
        dirty: number;
        flush_attempts: number;
        last_flush_error: string | null;
      }>(
        ctx.sql,
        "SELECT dirty, flush_attempts, last_flush_error FROM buffered_custom_events WHERE event_id = ?",
        "event-waiting",
      )[0],
    ).toEqual({
      dirty: 1,
      flush_attempts: 0,
      last_flush_error: "waiting_for_visit",
    });

    const invalid = await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        visitId: "visit-1",
        eventId: "event-invalid",
        eventName: "Bad Data",
        eventData: null,
      }),
    );
    expect(invalid.status).toBe(202);
    await expect(invalid.text()).resolves.toBe(
      "ignored:invalid_custom_event_data",
    );

    await postIngest(ctx.object, envelope());
    expect(
      localRows<{
        flush_due_at: number;
        next_due_at: number;
        flush_attempts: number;
        last_flush_error: string | null;
      }>(
        ctx.sql,
        "SELECT flush_due_at, next_due_at, flush_attempts, last_flush_error FROM buffered_custom_events WHERE event_id = ?",
        "event-waiting",
      )[0],
    ).toEqual({
      flush_due_at: NOW + 60_000,
      next_due_at: NOW + 60_000,
      flush_attempts: 0,
      last_flush_error: null,
    });
    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        visitId: "visit-1",
        eventId: "event-live",
        eventName: "Checkout Finished",
        eventData: {
          revenue: 42,
          coupon: "SAVE",
          nested: { valid: true },
        },
        sequence: 2,
      }),
    );

    vi.setSystemTime(NOW + 60_000);

    expect(
      localRows<{ count: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS count FROM buffered_custom_events",
      )[0]?.count,
    ).toBe(2);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );
    expect(flush.status).toBe(200);
    await expect(flush.json()).resolves.toEqual({ ok: true });

    expect(ctx.d1.batch).toHaveBeenCalled();
    expect(
      ctx.d1.all<{ event_id: string }>(
        "SELECT event_id FROM custom_events ORDER BY event_id",
      ),
    ).toEqual([{ event_id: "event-live" }, { event_id: "event-waiting" }]);
    expect(
      ctx.d1.all<{ name: string }>(
        "SELECT name FROM custom_event_names ORDER BY name",
      ),
    ).toEqual([{ name: "Checkout Finished" }, { name: "Checkout Started" }]);
    expect(
      ctx.d1
        .all<{
          path: string;
        }>("SELECT path FROM custom_event_json_paths ORDER BY path")
        .map((row) => row.path),
    ).toEqual(expect.arrayContaining(["/", "/cart/total", "/nested/valid"]));
    expect(
      localRows<{ dirty: number }>(
        ctx.sql,
        "SELECT dirty FROM buffered_custom_events WHERE event_id = ?",
        "event-live",
      )[0]?.dirty,
    ).toBe(0);
  });

  it("does not rewrite visit activity for an out-of-order custom event", async () => {
    const ctx = createTestDo();
    await postIngest(ctx.object, envelope());

    const before = localRows<{
      last_activity_at: number;
      buffer_revision: number;
    }>(
      ctx.sql,
      "SELECT last_activity_at, buffer_revision FROM buffered_visits WHERE visit_id = ?",
      "visit-1",
    )[0];

    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        eventId: "event-out-of-order",
        eventName: "Out of order",
        eventData: { ok: true },
        timestamp: NOW - 2_000,
      }),
    );

    const after = localRows<{
      last_activity_at: number;
      buffer_revision: number;
    }>(
      ctx.sql,
      "SELECT last_activity_at, buffer_revision FROM buffered_visits WHERE visit_id = ?",
      "visit-1",
    )[0];

    expect(after).toEqual(before);
    expect(
      localRows<{ event_id: string }>(
        ctx.sql,
        "SELECT event_id FROM buffered_custom_events WHERE event_id = ?",
        "event-out-of-order",
      ),
    ).toEqual([{ event_id: "event-out-of-order" }]);
  });

  it("force flushes pending ingest rows only for E2E flush requests", async () => {
    const regular = createTestDo();
    await postIngest(regular.object, envelope());

    const regularFlush = await regular.object.fetch(
      new Request("https://ingest.internal/flush?force=1", { method: "POST" }),
    );

    expect(regularFlush.status).toBe(200);
    expect(
      regular.d1.all<{ visit_id: string }>(
        "SELECT visit_id FROM visits WHERE visit_id = ?",
        "visit-1",
      ),
    ).toEqual([]);

    const e2e = createTestDo({ INSIGHTFLARE_E2E: "1" });
    await postIngest(e2e.object, envelope());
    await postIngest(
      e2e.object,
      envelope({
        kind: "custom_event",
        eventId: "event-force",
        eventName: "Force Flush",
        eventData: { ok: true },
        sequence: 1,
      }),
    );

    const forced = await e2e.object.fetch(
      new Request("https://ingest.internal/flush?force=1", { method: "POST" }),
    );

    expect(forced.status).toBe(200);
    expect(
      e2e.d1.all<{ visit_id: string }>(
        "SELECT visit_id FROM visits WHERE visit_id = ?",
        "visit-1",
      ),
    ).toEqual([{ visit_id: "visit-1" }]);
    expect(
      e2e.d1.all<{ event_id: string }>(
        "SELECT event_id FROM custom_events WHERE event_id = ?",
        "event-force",
      ),
    ).toEqual([{ event_id: "event-force" }]);
  });

  it("hydrates persisted visits when custom events arrive after the buffered row is gone", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "persisted-visit",
      status: "complete",
      ended_at: NOW - 500,
      finalized_at: NOW - 500,
    });

    const response = await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        visitId: "persisted-visit",
        eventId: "event-persisted",
        eventName: "Download",
        eventData: { file: "report.pdf" },
      }),
    );

    expect(response.status).toBe(202);
    expect(
      localRows<{ dirty: number; status: string }>(
        ctx.sql,
        "SELECT dirty, status FROM buffered_visits WHERE visit_id = ?",
        "persisted-visit",
      )[0],
    ).toEqual({ dirty: 0, status: "complete" });
    expect(
      localRows<{ event_name: string }>(
        ctx.sql,
        "SELECT event_name FROM buffered_custom_events WHERE event_id = ?",
        "event-persisted",
      )[0],
    ).toEqual({ event_name: "Download" });
  });

  it("falls back to individual D1 visit flushes when a batch fails", async () => {
    const points: Array<{
      indexes: string[];
      blobs: string[];
      doubles: number[];
    }> = [];
    const ctx = createTestDo({
      INVOCATION_METRICS: {
        writeDataPoint: vi.fn((point: (typeof points)[number]) =>
          points.push(point),
        ),
      } as unknown as AnalyticsEngineDataset,
    });
    ctx.d1.failBatchCalls = 1;
    await postIngest(ctx.object, envelope());
    vi.setSystemTime(NOW + 60_000);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    await vi.waitFor(() => expect(points).toHaveLength(2));
    // The first point was the successful /ingest; the recovered /flush still
    // records both a D1 failure and a typed local flush failure, exactly once.
    expect(points[1].indexes).toEqual(["do.flush:failure"]);
    expect(points[1].blobs[11]).toBe("d1_operation_failed");
    expect(JSON.parse(points[1].blobs[18]).signals).toContainEqual({
      code: "do_flush_visit_batch_failed",
      category: "database",
    });
    expect(ctx.d1.batch).toHaveBeenCalledTimes(2);
    expect(
      ctx.d1.all<{ visit_id: string }>(
        "SELECT visit_id FROM visits WHERE visit_id = ?",
        "visit-1",
      ),
    ).toEqual([{ visit_id: "visit-1" }]);
    expect(
      localRows<{ dirty: number }>(
        ctx.sql,
        "SELECT dirty FROM buffered_visits WHERE visit_id = ?",
        "visit-1",
      )[0]?.dirty,
    ).toBe(0);
  });

  it("retains rows that cannot be flushed after batch and individual failures", async () => {
    const ctx = createTestDo();
    ctx.d1.failBatchCalls = 2;
    await postIngest(ctx.object, envelope());
    vi.setSystemTime(NOW + 60_000);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(ctx.d1.batch).toHaveBeenCalledTimes(2);
    expect(
      localRows<{ count: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS count FROM buffered_visits",
      )[0]?.count,
    ).toBe(1);
    expect(
      localRows<{ dirty: number; flush_attempts: number }>(
        ctx.sql,
        "SELECT dirty, flush_attempts FROM buffered_visits WHERE visit_id = ?",
        "visit-1",
      )[0],
    ).toEqual({ dirty: 1, flush_attempts: 1 });
  });

  it("does not clear a newer local revision after D1 await", async () => {
    const ctx = createTestDo();
    await postIngest(ctx.object, envelope());
    vi.setSystemTime(NOW + 60_000);
    ctx.d1.beforeBatch = async () => {
      await postIngest(
        ctx.object,
        envelope({
          kind: "identify",
          userId: "updated-during-flush",
          userName: "Updated During Flush",
        }),
      );
    };

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      localRows<{
        dirty: number;
        user_id: string;
        buffer_revision: number;
      }>(
        ctx.sql,
        "SELECT dirty, user_id, buffer_revision FROM buffered_visits WHERE visit_id = ?",
        "visit-1",
      )[0],
    ).toMatchObject({ dirty: 1, user_id: "updated-during-flush" });
  });

  it("backs off custom events that still have no persisted visit during flush", async () => {
    const ctx = createTestDo();
    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        eventId: "event-orphan",
        eventName: "Orphan",
        eventData: { ok: true },
      }),
    );
    vi.setSystemTime(NOW + 60_000);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      localRows<{ count: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS count FROM buffered_custom_events",
      )[0]?.count,
    ).toBe(1);
    expect(
      localRows<{
        dirty: number;
        flush_attempts: number;
        last_flush_error: string;
      }>(
        ctx.sql,
        "SELECT dirty, flush_attempts, last_flush_error FROM buffered_custom_events WHERE event_id = ?",
        "event-orphan",
      )[0],
    ).toEqual({
      dirty: 1,
      flush_attempts: 1,
      last_flush_error: "waiting_for_visit",
    });
    expect(
      ctx.d1.all<{ count: number }>(
        "SELECT COUNT(*) AS count FROM custom_events",
      )[0]?.count,
    ).toBe(0);
  });

  it("cleans old flushed rows during manual flush", async () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "old-complete",
      status: "complete",
      ended_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
      finalized_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
      dirty: 0,
    });
    ctx.sql.exec(
      `
        INSERT INTO buffered_custom_events (
          event_id, site_id, visit_id, occurred_at, received_at, sequence,
          event_name, event_data_json, user_id, dirty, flush_attempts,
          last_flush_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      "old-event",
      "site-1",
      "old-complete",
      NOW - RECENT_EVENT_RETENTION_MS - 1,
      NOW - RECENT_EVENT_RETENTION_MS - 1,
      0,
      "Old Event",
      "{}",
      "",
      0,
      0,
      null,
      toSeconds(NOW),
    );

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      localRows<{ visits: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS visits FROM buffered_visits",
      )[0]?.visits,
    ).toBe(0);
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events",
      )[0]?.events,
    ).toBe(0);
  });

  it("finalizes timed-out visits during alarms and clears alarms when no work remains", async () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "stale-visit",
      started_at: NOW - VISIT_TIMEOUT_MS - 60_000,
      last_activity_at: NOW - VISIT_TIMEOUT_MS - 1,
      dirty: 0,
    });
    await ctx.state.storage.setAlarm(NOW);

    await ctx.object.alarm();

    expect(
      ctx.d1.all<{ visit_id: string; status: string }>(
        "SELECT visit_id, status FROM visits WHERE visit_id = ?",
        "stale-visit",
      )[0],
    ).toEqual({ visit_id: "stale-visit", status: "timeout" });
    expect(
      localRows<{ count: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS count FROM buffered_visits WHERE visit_id = ?",
        "stale-visit",
      )[0]?.count,
    ).toBe(0);
    expect(ctx.getAlarmAt()).toBeNull();
    expect(ctx.state.storage.deleteAlarm).toHaveBeenCalled();
  });

  it("reschedules alarms while open visits remain buffered", async () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "active-visit",
      last_activity_at: NOW,
      dirty: 0,
    });

    await ctx.object.alarm();

    expect(ctx.getAlarmAt()).toBe(NOW + VISIT_TIMEOUT_MS);
    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(
      NOW + VISIT_TIMEOUT_MS,
    );
  });

  it("only advances a later alarm and keeps an earlier alarm", async () => {
    const ctx = createTestDo();
    await postIngest(ctx.object, envelope());

    await ctx.state.storage.setAlarm(NOW + 2 * 60 * 60 * 1000);
    await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        userId: "user-1",
        userName: "User One",
      }),
    );
    expect(ctx.getAlarmAt()).toBe(NOW + 60_000);

    await ctx.state.storage.setAlarm(NOW + 30_000);
    await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        userId: "user-2",
        userName: "User Two",
      }),
    );
    expect(ctx.getAlarmAt()).toBe(NOW + 30_000);
  });

  it("ignores additional invalid validation shapes without buffering rows", async () => {
    const ctx = createTestDo();

    const missingClient = await postIngest(ctx.object, {
      ...envelope(),
      client: undefined,
    });
    expect(missingClient.status).toBe(202);
    await expect(missingClient.text()).resolves.toBe("ignored:missing_site_id");

    const cases: Array<{
      name: string;
      client: Partial<TrackerClientPayload>;
      reason: string;
    }> = [
      {
        name: "pageview visit",
        client: { kind: "pageview", visitId: "" },
        reason: "missing_visit_id",
      },
      {
        name: "leave visit",
        client: { kind: "leave", visitId: "" },
        reason: "missing_visit_id",
      },
      {
        name: "identify visit",
        client: { kind: "identify", visitId: "", userId: "user-1" },
        reason: "missing_visit_id",
      },
      {
        name: "identify user",
        client: { kind: "identify", userId: "" },
        reason: "missing_user_id",
      },
      {
        name: "custom event visit",
        client: {
          kind: "custom_event",
          visitId: "",
          eventName: "Clicked",
          eventData: {},
        },
        reason: "missing_visit_id",
      },
      {
        name: "custom event name",
        client: {
          kind: "custom_event",
          eventName: "",
          eventData: {},
        },
        reason: "missing_event_name",
      },
    ];

    for (const testCase of cases) {
      const response = await postIngest(ctx.object, envelope(testCase.client));
      expect(response.status, testCase.name).toBe(202);
      await expect(response.text(), testCase.name).resolves.toBe(
        `ignored:${testCase.reason}`,
      );
    }

    expect(
      localRows<{ visits: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS visits FROM buffered_visits",
      )[0]?.visits,
    ).toBe(0);
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events",
      )[0]?.events,
    ).toBe(0);
  });

  it("normalizes timestamp, session, referrer, and empty UTM fallbacks", async () => {
    const ctx = createTestDo();

    const response = await postIngest(
      ctx.object,
      envelope({
        timestamp: NOW + 10_000,
        startedAt: NOW - 60_000,
        query: "",
        referrerUrl: "https://EXAMPLE.com/other",
      }),
    );

    expect(response.status).toBe(202);
    const [visit] = localRows<{
      session_id: string;
      started_at: number;
      last_activity_at: number;
      referrer_url: string;
      referrer_host: string;
      utm_source: string;
    }>(
      ctx.sql,
      `SELECT session_id, started_at, last_activity_at, referrer_url,
              referrer_host, utm_source
       FROM buffered_visits
       WHERE visit_id = ?`,
      "visit-1",
    );
    expect(visit?.session_id).not.toBe("");
    expect(visit).toMatchObject({
      started_at: NOW,
      last_activity_at: NOW,
      referrer_url: "",
      referrer_host: "",
      utm_source: "",
    });
  });

  it("keeps duplicate pageviews and custom events idempotent", async () => {
    const ctx = createTestDo();

    await postIngest(ctx.object, envelope());
    const duplicatePageview = await postIngest(ctx.object, envelope());
    expect(duplicatePageview.status).toBe(202);
    await expect(duplicatePageview.text()).resolves.toBe("ok");

    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        eventId: "event-duplicate",
        eventName: "Duplicate",
        eventData: { ok: true },
      }),
    );
    const duplicateEvent = await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        eventId: "event-duplicate",
        eventName: "Duplicate",
        eventData: { ok: true },
      }),
    );

    expect(duplicateEvent.status).toBe(202);
    expect(
      localRows<{ visits: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS visits FROM buffered_visits",
      )[0]?.visits,
    ).toBe(1);
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events",
      )[0]?.events,
    ).toBe(1);
  });

  it("hydrates persisted visits when leave performance arrives without a buffered visit", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "persisted-perf",
      status: "complete",
      ended_at: NOW - 1_000,
      finalized_at: NOW - 1_000,
    });

    const response = await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "missing-open-visit",
        performanceVisitId: "persisted-perf",
        performance: {
          ttfb: 12.3456,
          lcp: 999.4,
        },
      }),
    );

    expect(response.status).toBe(202);
    const [visit] = localRows<{
      visit_id: string;
      status: string;
      dirty: number;
      perf_ttfb_ms: number;
      perf_lcp_ms: number;
    }>(
      ctx.sql,
      `SELECT visit_id, status, dirty, perf_ttfb_ms, perf_lcp_ms
       FROM buffered_visits
       WHERE visit_id = ?`,
      "persisted-perf",
    );
    expect(visit).toEqual({
      visit_id: "persisted-perf",
      status: "complete",
      dirty: 1,
      perf_ttfb_ms: 12.346,
      perf_lcp_ms: 999.4,
    });
  });

  it("projects the same bounded realtime payloads from narrow candidate rows in SQLite", () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "previous",
      session_id: "journey",
      started_at: NOW - 1900000,
      last_activity_at: NOW - 1900000,
      dirty: 0,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "old",
      session_id: "journey",
      started_at: NOW - 16000,
      last_activity_at: NOW - 16000,
      dirty: 0,
      status: "complete",
      ended_at: NOW - 9000,
      finalized_at: NOW - 9000,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "new",
      session_id: "journey",
      started_at: NOW - 6000,
      last_activity_at: NOW - 6000,
      dirty: 0,
      title: "new page",
      pathname: "/new",
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "hidden",
      session_id: "other",
      started_at: NOW - 12000,
      last_activity_at: NOW - 12000,
      status: "hidden_pending",
      hidden_at: NOW - 10000,
      dirty: 0,
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "custom",
      visit_id: "new",
      occurred_at: NOW - 3000,
      event_data_json: '{"value":42}',
      user_id: "custom-user",
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "orphan",
      visit_id: "missing",
      occurred_at: NOW - 1000,
      event_data_json: '{"x":"中文"}',
    });
    const queries: string[] = [];
    const context = {
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) => {
        queries.push(query);
        return localRows(ctx.sql, query, ...bindings) as T[];
      },
    };
    const from = NOW - 1800000;
    const legacy = readRecentRealtimeEvents(context, from, NOW);
    expect(legacy.map((row) => row.id)).toEqual([
      "orphan",
      "custom",
      "new",
      "leave:old",
      "hidden",
      "old",
    ]);
    expect(legacy.find((row) => row.id === "new")).toMatchObject({
      previousVisitId: "old",
      previousVisitStartedAt: NOW - 16000,
    });
    expect(legacy.find((row) => row.id === "old")).toMatchObject({
      previousVisitId: "previous",
      previousVisitStartedAt: NOW - 1900000,
    });
    for (const limit of [1, 2, 3, 5, 6, 7, 5001]) {
      const narrow = readRecentRealtimeEvents(context, from, NOW, limit, true);
      expect(narrow).toEqual(legacy.slice(0, limit));
      expect(queries.at(-1)).toContain("WITH candidates AS MATERIALIZED");
    }
  });

  it("probes older dirty visits even with no active rows and preserves active projection", () => {
    const ctx = createTestDo();
    const queries: string[] = [];
    const context = {
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) => {
        queries.push(query);
        return localRows(ctx.sql, query, ...bindings) as T[];
      },
    };
    const from = NOW - 1800000,
      active = NOW - 300000;
    const capture = () =>
      readActiveRealtimeVisitsWithCoverage(context, active, from, 1001);
    expect(capture()).toEqual({ visits: [], pendingOlderVisitsComplete: true });
    insertBufferedVisit(ctx.sql, {
      visit_id: "old-dirty",
      started_at: from - 1,
      last_activity_at: from - 1,
      dirty: 1,
      status: "complete",
      ended_at: from - 1,
      finalized_at: from - 1,
    });
    expect(capture()).toEqual({
      visits: [],
      pendingOlderVisitsComplete: false,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "old-clean",
      started_at: from - 2,
      last_activity_at: from - 2,
      dirty: 0,
      status: "complete",
      ended_at: from - 2,
      finalized_at: from - 2,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "active",
      started_at: NOW - 1000,
      last_activity_at: NOW - 1000,
      dirty: 1,
      status: "open",
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "boundary",
      started_at: from,
      last_activity_at: from,
      dirty: 1,
      status: "complete",
      ended_at: from,
      finalized_at: from,
    });
    expect(capture()).toEqual({
      visits: readActiveRealtimeVisits(context, active, 1001),
      pendingOlderVisitsComplete: false,
    });
    ctx.sql.exec(
      "UPDATE buffered_visits SET dirty=0 WHERE visit_id=?",
      "old-dirty",
    );
    expect(capture()).toEqual({
      visits: readActiveRealtimeVisits(context, active, 1001),
      pendingOlderVisitsComplete: true,
    });
    expect(queries.filter((q) => q.includes("pending_older"))).toHaveLength(4);
    for (let i = 0; i < 1001; i++)
      insertBufferedVisit(ctx.sql, {
        visit_id: "busy-" + i,
        started_at: from + 1,
        last_activity_at: from + 1,
        dirty: 1,
        status: "complete",
        ended_at: from + 1,
        finalized_at: from + 1,
      });
    expect(capture().pendingOlderVisitsComplete).toBe(false);
  });

  it("uses a deterministic compact prefix for timestamp ties and leave priority", () => {
    const ctx = createTestDo();
    const at = NOW - 1000;
    insertBufferedVisit(ctx.sql, {
      visit_id: "first",
      started_at: at,
      last_activity_at: at,
      status: "open",
      dirty: 0,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "second",
      started_at: at,
      last_activity_at: at,
      status: "open",
      dirty: 0,
    });
    insertBufferedVisit(ctx.sql, {
      visit_id: "ended",
      started_at: at - 2000,
      last_activity_at: at - 2000,
      status: "complete",
      ended_at: at,
      finalized_at: at,
      dirty: 0,
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "event",
      visit_id: "first",
      occurred_at: at,
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "reserved",
      visit_id: "first",
      occurred_at: at,
      event_name: "__presence_leave",
    });
    const context = {
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
        localRows(ctx.sql, query, ...bindings) as T[],
    };
    const full = readRecentRealtimeEvents(
      context,
      NOW - 1800000,
      NOW,
      10,
      true,
    );
    expect(full.map((row) => row.id)).toEqual([
      "first",
      "second",
      "event",
      "reserved",
      "leave:ended",
      "ended",
    ]);
    for (let limit = 1; limit <= full.length; limit++) {
      expect(
        readRecentRealtimeEvents(context, NOW - 1800000, NOW, limit, true),
      ).toEqual(full.slice(0, limit));
    }
  });

  it("pushes snapshots and realtime events to websocket clients and prunes stale sockets", async () => {
    const ctx = createTestDo();
    insertBufferedVisit(ctx.sql, {
      visit_id: "socket-active",
      last_activity_at: NOW - 1_000,
      dirty: 0,
      screen_width: null,
      screen_height: null,
      os: "",
      os_version: "13",
    });

    const pairs: Array<[FakeWebSocket, FakeWebSocket]> = [
      [new FakeWebSocket(), new FakeWebSocket()],
      [new FakeWebSocket(), new FakeWebSocket()],
      [new FakeWebSocket(), new FakeWebSocket()],
    ];
    const issuedPairs: Array<readonly [FakeWebSocket, FakeWebSocket]> = [];
    class TestWebSocketPair {
      constructor() {
        const pair = pairs.shift();
        if (!pair) throw new Error("unexpected websocket pair");
        issuedPairs.push(pair);
        return pair;
      }
    }
    const wsRequest = (url: string) =>
      ({
        url,
        method: "GET",
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "upgrade"
              ? "websocket"
              : name.toLowerCase() === REALTIME_LEASE_HEADER
                ? String(Date.now() + REALTIME_LEASE_MAX_MS)
                : name.toLowerCase() === REALTIME_USER_HEADER
                  ? "user-1"
                  : null,
        },
      }) as unknown as Request;
    const RealResponse = globalThis.Response;
    vi.stubGlobal("WebSocketPair", TestWebSocketPair);
    vi.stubGlobal("Response", FakeUpgradeResponse);

    const firstUpgrade = await ctx.object.fetch(
      wsRequest("https://ingest.internal/ws?siteId=site-1&snapshot=bounded-v1"),
    );
    const secondUpgrade = await ctx.object.fetch(
      wsRequest("https://ingest.internal/ws?siteId=site-1"),
    );
    const thirdUpgrade = await ctx.object.fetch(
      wsRequest("https://ingest.internal/ws?siteId=site-1&snapshot=compact-v1"),
    );
    vi.stubGlobal("Response", RealResponse);

    expect(firstUpgrade.status).toBe(101);
    expect(secondUpgrade.status).toBe(101);
    expect(thirdUpgrade.status).toBe(101);

    const [, healthyServer] = issuedPairs[0]!;
    const [, staleServer] = issuedPairs[1]!;
    const [, errorServer] = issuedPairs[2]!;

    expect(healthyServer.accepted).toBe(true);
    const compact = JSON.parse(errorServer.sent[0] ?? "{}").data;
    expect(compact.encoding).toBe("compact-v1");
    expect(decodeSnapshotBlocks(compact.eventBlocks, 5000)).toEqual(
      JSON.parse(healthyServer.sent[0] ?? "{}").data.events,
    );
    expect(decodeSnapshotBlocks(compact.visitBlocks, 1000)).toEqual(
      JSON.parse(healthyServer.sent[0] ?? "{}").data.visits,
    );
    expect(JSON.parse(staleServer.sent[0] ?? "{}").data).not.toHaveProperty(
      "coverage",
    );
    const initialSnapshot = JSON.parse(healthyServer.sent[0] ?? "{}");
    expect(initialSnapshot).toMatchObject({
      type: "snapshot",
      data: {
        activeNow: 1,
        coverage: {
          fromMs: NOW - RECENT_EVENT_RETENTION_MS,
          toMs: NOW,
          eventsComplete: true,
          visitsComplete: true,
        },
        visits: [
          {
            visitId: "socket-active",
            screenWidth: null,
            screenHeight: null,
            osVersion: "13",
          },
        ],
      },
    });

    staleServer.failSend = true;
    ctx.object.webSocketError(
      errorServer as unknown as WebSocket,
      new Error("forced websocket error"),
    );
    expect(errorServer.closed).toBe(true);

    await postIngest(
      ctx.object,
      envelope({
        visitId: "socket-visit",
        visitorId: "socket-visitor",
        pathname: "/socket",
        timestamp: NOW - 2_000,
        startedAt: NOW - 2_000,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "custom_event",
        visitId: "socket-visit",
        eventId: "socket-event",
        eventName: "Socket Event",
        eventData: { ok: true },
        timestamp: NOW - 1_000,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "identify",
        visitId: "socket-visit",
        userId: "socket-user",
        userName: "Socket User",
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "socket-visit",
        visibilityState: "hidden",
        timestamp: NOW - 500,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "visibility",
        visitId: "socket-visit",
        visibilityState: "visible",
        timestamp: NOW - 250,
      }),
    );
    await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "socket-visit",
        timestamp: NOW,
      }),
    );

    const messages = healthyServer.sent
      .slice(1)
      .map((payload) => JSON.parse(payload));
    expect(
      messages.filter((message) => message.type === "duration-finalized-v1"),
    ).toEqual([
      {
        type: "duration-finalized-v1",
        data: ["socket-visit", NOW - 2000, 2000],
      },
    ]);
    const eventMessages = messages.filter(
      (message) => message.type === "event",
    );
    expect(eventMessages.map((message) => message.data.eventType)).toEqual([
      "visit",
      "Socket Event",
      "identify",
      "visibility",
      "visibility",
      "__presence_leave",
    ]);
    expect(eventMessages[2]?.data).toMatchObject({
      eventKind: "identify",
      visitId: "socket-visit",
      sessionId: expect.any(String),
      visitorId: "socket-visitor",
      userId: "socket-user",
      userName: "Socket User",
    });
    expect(eventMessages[3]?.data).toMatchObject({
      eventKind: "visibility",
      visibilityState: "hidden",
      visitId: "socket-visit",
      sessionId: expect.any(String),
      visitorId: "socket-visitor",
      pathname: "/socket",
      hostname: "example.com",
      title: "Docs",
      browser: "Chrome",
      os: "Windows",
      country: "US",
    });
    expect(eventMessages[4]?.data).toMatchObject({
      eventKind: "visibility",
      visibilityState: "visible",
      status: "open",
      hiddenAt: null,
      visitId: "socket-visit",
    });
    expect(staleServer.closed).toBe(true);

    vi.setSystemTime(NOW + REALTIME_LEASE_MAX_MS);
    await postIngest(
      ctx.object,
      envelope({
        visitId: "after-lease-expiry",
        timestamp: Date.now(),
        startedAt: Date.now(),
      }),
    );
    expect(healthyServer.closed).toBe(true);
    expect(healthyServer.sent).toHaveLength(8);
    ctx.object.webSocketClose(
      healthyServer as unknown as WebSocket,
      1000,
      "",
      true,
    );
    await postIngest(
      ctx.object,
      envelope({
        visitId: "after-close",
      }),
    );
    expect(healthyServer.sent).toHaveLength(8);

    const snapshot = await ctx.object.fetch(
      new Request("https://ingest.internal/snapshot?from=NaN&to=NaN&limit=NaN"),
    );
    await expect(snapshot.json()).resolves.toMatchObject({
      ok: true,
      events: expect.arrayContaining([
        expect.objectContaining({
          id: "leave:socket-visit",
          eventType: "__presence_leave",
        }),
      ]),
    });
  });

  it("retains custom events when D1 custom event flush expansion or insert verification fails", async () => {
    const points: Array<{
      indexes: string[];
      blobs: string[];
      doubles: number[];
    }> = [];
    const invalidJsonCtx = createTestDo({
      INVOCATION_METRICS: {
        writeDataPoint: vi.fn((point: (typeof points)[number]) =>
          points.push(point),
        ),
      } as unknown as AnalyticsEngineDataset,
    });
    invalidJsonCtx.d1.insertVisit({ visit_id: "visit-invalid-json" });
    insertBufferedCustomEvent(invalidJsonCtx.sql, {
      event_id: "event-invalid-json",
      visit_id: "visit-invalid-json",
      event_data_json: "{not-json",
    });
    vi.setSystemTime(NOW + 60_000);

    const invalidJsonFlush = await invalidJsonCtx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(invalidJsonFlush.status).toBe(200);
    await vi.waitFor(() => expect(points).toHaveLength(1));
    expect(points[0].indexes).toEqual(["do.flush:failure"]);
    expect(points[0].blobs[11]).toBe("do_flush_custom_event_failed");
    expect(points[0].doubles[17]).toBe(200);
    expect(JSON.stringify(points[0])).not.toContain("{not-json");
    expect(
      localRows<{ events: number }>(
        invalidJsonCtx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events",
      )[0]?.events,
    ).toBe(1);

    const missingInsertCtx = createTestDo();
    missingInsertCtx.d1.insertVisit({ visit_id: "visit-removed-before-batch" });
    insertBufferedCustomEvent(missingInsertCtx.sql, {
      event_id: "event-missing-insert",
      visit_id: "visit-removed-before-batch",
      event_name: "Missing Insert",
      event_data_json: '{"ok":true}',
    });
    missingInsertCtx.d1.beforeBatch = () => {
      missingInsertCtx.d1.db
        .prepare("DELETE FROM visits WHERE visit_id = ?")
        .run("visit-removed-before-batch");
    };

    const missingInsertFlush = await missingInsertCtx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(missingInsertFlush.status).toBe(200);
    expect(
      localRows<{ events: number }>(
        missingInsertCtx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events",
      )[0]?.events,
    ).toBe(1);
    expect(
      missingInsertCtx.d1.all<{ events: number }>(
        "SELECT COUNT(*) AS events FROM custom_events",
      )[0]?.events,
    ).toBe(0);
  });

  it("hydrates persisted orphan custom event visits and deletes old unresolved orphans during cleanup", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "late-persisted",
      status: "complete",
      ended_at: NOW - 1_000,
      finalized_at: NOW - 1_000,
    });

    for (let index = 0; index < 8; index += 1) {
      insertBufferedCustomEvent(ctx.sql, {
        event_id: `event-old-${index}`,
        visit_id: `missing-${index}`,
        occurred_at: NOW - VISIT_TIMEOUT_MS - 10_000 + index,
        received_at: NOW - VISIT_TIMEOUT_MS - 10_000 + index,
        created_at: toSeconds(NOW - VISIT_TIMEOUT_MS - 10_000 + index),
      });
    }
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "event-hydrate",
      visit_id: "late-persisted",
      occurred_at: NOW - VISIT_TIMEOUT_MS - 1_000,
      received_at: NOW - VISIT_TIMEOUT_MS - 1_000,
      flush_due_at: NOW + 60 * 60 * 1000,
      next_due_at: NOW + 60 * 60 * 1000,
      created_at: toSeconds(NOW - VISIT_TIMEOUT_MS - 1_000),
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "event-delete",
      visit_id: "still-missing",
      occurred_at: NOW - VISIT_TIMEOUT_MS - 500,
      received_at: NOW - VISIT_TIMEOUT_MS - 500,
      created_at: toSeconds(NOW - VISIT_TIMEOUT_MS - 500),
    });

    vi.setSystemTime(NOW + 60_000);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      localRows<{ dirty: number; status: string }>(
        ctx.sql,
        "SELECT dirty, status FROM buffered_visits WHERE visit_id = ?",
        "late-persisted",
      )[0],
    ).toEqual({ dirty: 0, status: "complete" });
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events WHERE event_id = ?",
        "event-hydrate",
      )[0]?.events,
    ).toBe(1);
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events WHERE event_id = ?",
        "event-delete",
      )[0]?.events,
    ).toBe(0);
  });

  it("reports diagnostics when alarm lookup fails", async () => {
    const ctx = createTestDo();
    vi.mocked(ctx.state.storage.getAlarm).mockRejectedValueOnce(
      new Error("alarm unavailable"),
    );

    const diagnostic = await ctx.object.fetch(
      new Request("https://ingest.internal/diagnostic"),
    );

    expect(diagnostic.status).toBe(200);
    await expect(diagnostic.json()).resolves.toMatchObject({
      ok: true,
      alarm: {
        scheduledAt: null,
      },
    });
  });

  it("normalizes diagnostics when storage aggregates are missing or nonnumeric", async () => {
    const ctx = createTestDo();
    const originalExec = ctx.sql.exec.bind(ctx.sql);
    vi.spyOn(ctx.sql, "exec").mockImplementation(
      (query: string, ...bindings: SqlBinding[]) => {
        const normalized = query.replace(/\s+/g, " ");
        if (normalized.includes("SELECT COUNT(*) AS c FROM buffered_visits")) {
          return new SqlResult([], 0);
        }
        if (
          normalized.includes(
            "SELECT status, COUNT(*) AS c FROM buffered_visits GROUP BY status",
          )
        ) {
          return new SqlResult([{ status: "open", c: null }], 0);
        }
        if (normalized.includes("oldestStartedAt")) {
          return new SqlResult(
            [
              {
                total: "NaN",
                stale: "Infinity",
                timedOut: "nope",
                hardAged: null,
                futureSkewed: "1",
                oldestStartedAt: "not-a-timestamp",
                newestActivityAt: "123",
                futureMaxActivityAt: undefined,
              } as SqlRow,
            ],
            0,
          );
        }
        if (
          normalized.includes("FROM buffered_visits") &&
          normalized.includes("MAX(flush_attempts) AS maxAttempts")
        ) {
          return new SqlResult(
            [{ total: "NaN", stuck: "Infinity", maxAttempts: "5" }],
            0,
          );
        }
        if (normalized.includes("FROM buffered_custom_events")) {
          return new SqlResult(
            [
              {
                total: "NaN",
                dirty: "bad",
                stuck: "Infinity",
                maxAttempts: "nope",
                oldestOccurredAt: "bad",
              },
            ],
            0,
          );
        }
        return originalExec(query, ...bindings);
      },
    );
    vi.mocked(ctx.state.storage.getAlarm).mockResolvedValueOnce(
      "not-a-number" as never,
    );

    const diagnostic = await ctx.object.fetch(
      new Request("https://ingest.internal/diagnostic"),
    );

    expect(diagnostic.status).toBe(200);
    await expect(diagnostic.json()).resolves.toMatchObject({
      ok: true,
      visits: {
        total: 0,
        byStatus: { open: 0 },
        open: {
          total: 0,
          stale: 0,
          timedOut: 0,
          hardAged: 0,
          futureSkewed: 1,
          oldestStartedAt: null,
          newestActivityAt: 123,
          futureMaxActivityAt: null,
        },
        dirty: {
          total: 0,
          stuck: 0,
          maxFlushAttempts: 5,
        },
      },
      customEvents: {
        total: 0,
        dirty: 0,
        stuck: 0,
        maxFlushAttempts: 0,
        oldestOccurredAt: null,
      },
      alarm: {
        scheduledAt: null,
      },
    });
  });

  it("repairs legacy buffered custom event schemas during initialization", () => {
    const legacySql = new SqliteSqlStorage();
    legacySql.exec(`
      CREATE TABLE buffered_custom_events (
        event_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        visit_id TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        pathname TEXT NOT NULL,
        hostname TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        event_name TEXT NOT NULL,
        event_data_json TEXT NOT NULL DEFAULT '{}',
        dirty INTEGER NOT NULL DEFAULT 1,
        flush_attempts INTEGER NOT NULL DEFAULT 0,
        last_flush_error TEXT,
        created_at INTEGER NOT NULL
      )
    `);

    createTestDo({}, legacySql);

    expect(
      localRows<{ name: string }>(
        legacySql,
        "PRAGMA table_info(buffered_custom_events)",
      ).map((column) => column.name),
    ).toEqual(
      expect.arrayContaining([
        "received_at",
        "sequence",
        "user_id",
        "next_due_at",
        "flush_due_at",
        "buffer_revision",
      ]),
    );

    const missingUserSql = new SqliteSqlStorage();
    missingUserSql.exec(`
      CREATE TABLE buffered_custom_events (
        event_id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        visit_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        sequence INTEGER NOT NULL DEFAULT 0,
        event_name TEXT NOT NULL,
        event_data_json TEXT NOT NULL DEFAULT '{}',
        dirty INTEGER NOT NULL DEFAULT 1,
        flush_attempts INTEGER NOT NULL DEFAULT 0,
        last_flush_error TEXT,
        created_at INTEGER NOT NULL
      )
    `);

    createTestDo({}, missingUserSql);

    expect(
      localRows<{ name: string }>(
        missingUserSql,
        "PRAGMA table_info(buffered_custom_events)",
      ).map((column) => column.name),
    ).toEqual(
      expect.arrayContaining([
        "user_id",
        "next_due_at",
        "flush_due_at",
        "buffer_revision",
      ]),
    );
  });

  it("uses deadline indexes for alarm selection and flush selection", () => {
    const ctx = createTestDo();
    const visitIndexes = localRows<{ name: string }>(
      ctx.sql,
      "PRAGMA index_list(buffered_visits)",
    ).map((row) => row.name);
    const eventIndexes = localRows<{ name: string }>(
      ctx.sql,
      "PRAGMA index_list(buffered_custom_events)",
    ).map((row) => row.name);

    expect(visitIndexes).toEqual(
      expect.arrayContaining([
        "idx_buffered_visits_next_due",
        "idx_buffered_visits_dirty_flush_due",
      ]),
    );
    expect(
      localRows<{ name: string; seqno: number }>(
        ctx.sql,
        "PRAGMA index_info(idx_buffered_visits_dirty_flush_due)",
      )
        .sort((left, right) => left.seqno - right.seqno)
        .map((row) => row.name),
    ).toEqual(["dirty", "flush_due_at", "flush_attempts"]);
    expect(visitIndexes).not.toEqual(
      expect.arrayContaining([
        "idx_buffered_visits_dirty_updated",
        "idx_buffered_visits_status_last_activity",
        "idx_buffered_visits_site_visit_status",
        "idx_buffered_visits_started_at",
        "idx_buffered_visits_ended_at",
      ]),
    );
    expect(eventIndexes).toEqual(
      expect.arrayContaining([
        "idx_buffered_custom_events_next_due",
        "idx_buffered_custom_events_dirty_flush_due",
      ]),
    );
    expect(eventIndexes).not.toContain(
      "idx_buffered_custom_events_dirty_occurred",
    );

    const visitPlan = localRows<{ detail: string }>(
      ctx.sql,
      `EXPLAIN QUERY PLAN
       SELECT next_due_at
       FROM buffered_visits
       WHERE next_due_at IS NOT NULL
       ORDER BY next_due_at ASC, visit_id ASC
       LIMIT 1`,
    );
    const flushPlan = localRows<{ detail: string }>(
      ctx.sql,
      `EXPLAIN QUERY PLAN
       SELECT visit_id
       FROM buffered_visits
       WHERE dirty = 1 AND flush_due_at IS NOT NULL AND flush_due_at <= ?
       ORDER BY flush_due_at ASC, updated_at ASC, flush_attempts ASC
       LIMIT ?`,
      NOW,
      10,
    );
    const eventPlan = localRows<{ detail: string }>(
      ctx.sql,
      `EXPLAIN QUERY PLAN
       SELECT next_due_at
       FROM buffered_custom_events
       WHERE next_due_at IS NOT NULL
       ORDER BY next_due_at ASC, event_id ASC
       LIMIT 1`,
    );
    const eventFlushPlan = localRows<{ detail: string }>(
      ctx.sql,
      `EXPLAIN QUERY PLAN
       SELECT event_id
       FROM buffered_custom_events
       WHERE dirty = 1 AND flush_due_at IS NOT NULL AND flush_due_at <= ?
       ORDER BY flush_due_at ASC, created_at ASC, flush_attempts ASC
       LIMIT ?`,
      NOW,
      10,
    );

    expect(visitPlan.map((row) => row.detail).join(" ")).toContain(
      "idx_buffered_visits_next_due",
    );
    expect(flushPlan.map((row) => row.detail).join(" ")).toContain(
      "idx_buffered_visits_dirty_flush_due",
    );
    expect(eventPlan.map((row) => row.detail).join(" ")).toContain(
      "idx_buffered_custom_events_next_due",
    );
    expect(eventFlushPlan.map((row) => row.detail).join(" ")).toContain(
      "idx_buffered_custom_events_dirty_flush_due",
    );
  });

  it("reschedules alarms when dirty custom events remain after the alarm flush budget", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "event-budget-visit",
      status: "complete",
      ended_at: NOW - 1_000,
      finalized_at: NOW - 1_000,
    });

    for (let index = 0; index < 21; index += 1) {
      insertBufferedCustomEvent(ctx.sql, {
        event_id: `event-budget-${index}`,
        visit_id: "event-budget-visit",
        event_name: "Budget Event",
        event_data_json: '{"ok":true}',
      });
    }

    vi.setSystemTime(NOW + 60_000);

    await ctx.object.alarm();

    expect(ctx.getAlarmAt()).toBe(NOW + 120_000);
    expect(
      localRows<{ dirty: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS dirty FROM buffered_custom_events WHERE dirty = 1",
      )[0]?.dirty,
    ).toBe(1);
  });

  it("reschedules alarms when dirty visits remain after the alarm flush budget", async () => {
    const ctx = createTestDo();
    for (let index = 0; index < 201; index += 1) {
      insertBufferedVisit(ctx.sql, {
        visit_id: `visit-budget-${index}`,
        session_id: `session-budget-${index}`,
        status: "complete",
        ended_at: NOW - 1_000,
        finalized_at: NOW - 1_000,
        dirty: 1,
      });
    }

    vi.setSystemTime(NOW + 60_000);

    await ctx.object.alarm();

    expect(ctx.getAlarmAt()).toBe(NOW + 120_000);
    expect(
      localRows<{ dirty: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS dirty FROM buffered_visits WHERE dirty = 1",
      )[0]?.dirty,
    ).toBe(101);
    expect(ctx.state.storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("deletes old flushed custom event rows immediately after successful D1 flush", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "old-event-visit",
      status: "complete",
      ended_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
      finalized_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
    });
    insertBufferedCustomEvent(ctx.sql, {
      event_id: "old-flushed-event",
      visit_id: "old-event-visit",
      event_name: "Old Flushed",
      event_data_json: '{"ok":true}',
      occurred_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
      received_at: NOW - RECENT_EVENT_RETENTION_MS - 1,
      created_at: toSeconds(NOW - RECENT_EVENT_RETENTION_MS - 1),
    });

    vi.setSystemTime(NOW + 60_000);

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      ctx.d1.all<{ event_id: string }>(
        "SELECT event_id FROM custom_events WHERE event_id = ?",
        "old-flushed-event",
      ),
    ).toEqual([{ event_id: "old-flushed-event" }]);
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events WHERE event_id = ?",
        "old-flushed-event",
      )[0]?.events,
    ).toBe(0);
  });

  it("keeps old orphan events when cleanup hydrates every missing visit from D1", async () => {
    const ctx = createTestDo();
    ctx.d1.insertVisit({
      visit_id: "only-persisted-orphan",
      status: "complete",
      ended_at: NOW - VISIT_TIMEOUT_MS - 1_000,
      finalized_at: NOW - VISIT_TIMEOUT_MS - 1_000,
    });
    for (let index = 0; index < 21; index += 1) {
      insertBufferedCustomEvent(ctx.sql, {
        event_id: `only-hydrated-event-${index}`,
        visit_id: "only-persisted-orphan",
        event_name: "Hydrated Orphan",
        event_data_json: '{"ok":true}',
        occurred_at: NOW - VISIT_TIMEOUT_MS - 1_000 + index,
        received_at: NOW - VISIT_TIMEOUT_MS - 1_000 + index,
        created_at: toSeconds(NOW - VISIT_TIMEOUT_MS - 1_000 + index),
      });
    }

    const flush = await ctx.object.fetch(
      new Request("https://ingest.internal/flush", { method: "POST" }),
    );

    expect(flush.status).toBe(200);
    expect(
      localRows<{ dirty: number }>(
        ctx.sql,
        "SELECT dirty FROM buffered_visits WHERE visit_id = ?",
        "only-persisted-orphan",
      )[0],
    ).toEqual({ dirty: 0 });
    expect(
      localRows<{ events: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS events FROM buffered_custom_events WHERE event_id = ?",
        "only-hydrated-event-20",
      )[0]?.events,
    ).toBe(1);
  });

  it("records websocket initial snapshot send failures in the invocation log", async () => {
    const points: Array<{
      indexes: string[];
      blobs: string[];
      doubles: number[];
    }> = [];
    const ctx = createTestDo({
      INVOCATION_METRICS: {
        writeDataPoint: vi.fn((point: (typeof points)[number]) =>
          points.push(point),
        ),
      } as unknown as AnalyticsEngineDataset,
    });
    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    server.failSend = true;
    class FailingSnapshotWebSocketPair {
      constructor() {
        return [client, server];
      }
    }
    const RealResponse = globalThis.Response;
    vi.stubGlobal("WebSocketPair", FailingSnapshotWebSocketPair);
    vi.stubGlobal("Response", FakeUpgradeResponse);

    const response = await ctx.object.fetch({
      url: "https://ingest.internal/ws",
      method: "GET",
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "upgrade"
            ? "websocket"
            : name.toLowerCase() === REALTIME_LEASE_HEADER
              ? String(Date.now() + REALTIME_LEASE_MAX_MS)
              : name.toLowerCase() === REALTIME_USER_HEADER
                ? "user-1"
                : null,
      },
    } as unknown as Request);
    vi.stubGlobal("Response", RealResponse);

    expect(response.status).toBe(101);
    expect(server.accepted).toBe(true);
    await vi.waitFor(() => expect(points).toHaveLength(1));
    expect(points[0].indexes).toEqual(["do.ws:failure"]);
    expect(points[0].blobs[11]).toBe("websocket_snapshot_failed");
    expect(points[0].doubles[17]).toBe(101);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "do",
        trigger: "request",
        request: expect.objectContaining({ route: "/ws", status: 101 }),
        logs: expect.arrayContaining([
          expect.objectContaining({ message: "do.websocket.snapshot_failed" }),
        ]),
      }),
    );
  });

  it("ignores leave updates that lose the open-visit race", async () => {
    const ctx = createTestDo();
    await postIngest(
      ctx.object,
      envelope({
        visitId: "race-visit",
        startedAt: NOW - 10_000,
        timestamp: NOW - 10_000,
      }),
    );

    const originalExec = ctx.sql.exec.bind(ctx.sql);
    vi.spyOn(ctx.sql, "exec").mockImplementation(
      (query: string, ...bindings: SqlBinding[]) => {
        const normalized = query.replace(/\s+/g, " ");
        if (
          normalized.includes("UPDATE buffered_visits") &&
          normalized.includes("duration_source = ?") &&
          normalized.includes("exit_reason = ?") &&
          normalized.includes(
            "WHERE visit_id = ? AND status IN ('open', 'hidden_pending')",
          )
        ) {
          originalExec(
            "UPDATE buffered_visits SET status = 'complete' WHERE visit_id = ?",
            "race-visit",
          );
        }
        return originalExec(query, ...bindings);
      },
    );

    const response = await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "race-visit",
        timestamp: NOW,
      }),
    );

    expect(response.status).toBe(202);
    expect(console.log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: "do",
        traceId: "trace-1",
        logs: expect.arrayContaining([
          expect.objectContaining({ message: "do.ingest.leave_race_lost" }),
          expect.objectContaining({ message: "do.ingest.leave_ignored" }),
        ]),
      }),
    );
    await expect(
      (
        await ctx.object.fetch(
          new Request(
            "https://ingest.internal/snapshot?from=0&to=9999999999999&limit=10",
          ),
        )
      ).json(),
    ).resolves.toMatchObject({
      events: expect.not.arrayContaining([
        expect.objectContaining({ eventType: "__presence_leave" }),
      ]),
    });
  });

  it("does not hydrate performance rows when neither buffered nor persisted visit exists", async () => {
    const ctx = createTestDo();

    const response = await postIngest(
      ctx.object,
      envelope({
        kind: "leave",
        visitId: "missing-leave",
        performanceVisitId: "missing-performance",
        performance: {
          ttfb: 10,
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(
      localRows<{ visits: number }>(
        ctx.sql,
        "SELECT COUNT(*) AS visits FROM buffered_visits",
      )[0]?.visits,
    ).toBe(0);
  });

  it("identifies persisted visits without user names or session ids and swallows D1 write failures", async () => {
    const persistedCtx = createTestDo();
    persistedCtx.d1.insertVisit({
      visit_id: "persisted-no-name",
      user_id: "",
      user_name: "",
    });

    const persistedIdentify = await postIngest(
      persistedCtx.object,
      envelope({
        kind: "identify",
        visitId: "persisted-no-name",
        userId: "user-without-name",
        userName: "",
      }),
    );

    expect(persistedIdentify.status).toBe(202);
    expect(
      persistedCtx.d1.all<{ user_id: string; user_name: string | null }>(
        "SELECT user_id, user_name FROM visits WHERE visit_id = ?",
        "persisted-no-name",
      )[0],
    ).toEqual({ user_id: "user-without-name", user_name: null });

    const failingCtx = createTestDo();
    failingCtx.d1.insertVisit({
      visit_id: "persisted-failing-identify",
      user_id: "",
      user_name: "",
    });
    failingCtx.d1.failRunCalls = 1;

    const failingIdentify = await postIngest(
      failingCtx.object,
      envelope({
        kind: "identify",
        visitId: "persisted-failing-identify",
        userId: "lost-user",
        userName: "",
      }),
    );

    expect(failingIdentify.status).toBe(202);
    expect(
      failingCtx.d1.all<{ user_id: string; user_name: string | null }>(
        "SELECT user_id, user_name FROM visits WHERE visit_id = ?",
        "persisted-failing-identify",
      )[0],
    ).toEqual({ user_id: "", user_name: "" });

    const lookupFailingCtx = createTestDo();
    lookupFailingCtx.d1.failFirstCalls = 1;
    const lookupFailingIdentify = await postIngest(
      lookupFailingCtx.object,
      envelope({
        kind: "identify",
        visitId: "missing-persisted-visit",
        userId: "lookup-failed-user",
        userName: "",
      }),
    );
    expect(lookupFailingIdentify.status).toBe(202);
  });
});

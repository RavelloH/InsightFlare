import { DurableObject } from "cloudflare:workers";

import { createDatabaseRuntime } from "@/lib/db";
import {
  type TrafficVisitSnapshot,
  writeEventAnalyticsPoint,
  writeTrafficPageviewFact,
  writeTrafficSessionEndedFact,
  writeTrafficVisitFinalizedFact,
} from "@/lib/edge/analytics-engine/index";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  currentInvocationLogger,
  errorLogData,
  type InvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type {
  Env,
  IngestEnvelopePayload,
  NormalizedCustomEvent,
  NormalizedIdentify,
  NormalizedLeave,
  NormalizedPageview,
  NormalizedVisibility,
  TrackerPerformancePayload,
} from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";
import {
  COMPACT_SNAPSHOT_PROTOCOL,
  type RealtimeSnapshotProtocol,
  resolveSnapshotProtocol,
} from "@/lib/realtime/snapshot-codec";
import { REALTIME_REFRESH_SNAPSHOT } from "@/lib/realtime/types";
import type { DoDiagnosticPayload } from "@/lib/system-performance";

import type { LogDoEngine } from "./v2/engine";
import {
  importV1,
  prepareV1Migration,
  readMigrationMarker,
} from "./v2/migrate-v1";
import { createLogDoRuntime, instrumentLogDoStorage } from "./v2/runtime-host";
import {
  DELETED_STREAM_EPOCH,
  readStreamReceipt,
  StreamEpochFencedError,
} from "./v2/stream-receipt";
import {
  attachPerformanceToVisit as attachPerformanceToVisitInBufferStore,
  findRecentVisitorSession as findRecentVisitorSessionInBufferStore,
  getVisitContext as getVisitContextFromBufferStore,
  insertBufferedCustomEvent as insertBufferedCustomEventInBufferStore,
  insertBufferedVisitRow as insertBufferedVisitRowInBufferStore,
  insertCustomEvent as insertCustomEventInBufferStore,
  insertVisit as insertVisitInBufferStore,
  readPersistedVisitRow as readPersistedVisitRowFromBufferStore,
  updateOpenVisitActivity as updateOpenVisitActivityInBufferStore,
} from "./buffer-store";
import {
  ACTIVE_NOW_WINDOW_MS,
  D1_FLUSH_INTERVAL_MS,
  HIDDEN_LEAVE_GRACE_MS,
  VISIT_TIMEOUT_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "./constants";
import { handleIngestDiagnostic } from "./diagnostic";
import {
  cleanupBufferedRows as cleanupBufferedRowsInFlushStore,
  flushPendingToD1 as flushPendingToD1InFlushStore,
  flushTimeouts as flushTimeoutsInFlushStore,
} from "./flush";
import { resolveSitePk } from "./flush-types";
import { jsonResponse, type RealtimeSnapshotRecord } from "./normalize";
import { pageviewTrafficSnapshot } from "./pageview-snapshot";
import {
  pushDurationFinalizationToSockets,
  pushInitialRealtimeSnapshot,
  pushRealtimeRecordToSockets,
  readActiveRealtimeVisits,
  readRecentRealtimeEvents,
  snapshotQueryParams,
} from "./realtime";
import {
  readRealtimeWidgetAggregate,
  type RealtimeWidgetAggregate,
} from "./realtime-widget";
import { normalizeIngestRecord } from "./record-normalize";
import { getEarliestDueWork } from "./scheduler";
import { advanceAnalyticsSession } from "./session-state";
import type { SqlBinding } from "./sql";
import { IngestSqlAccess } from "./sql-access";
import { toUnixSeconds } from "./time";
import type {
  BufferedCustomEventInput,
  BufferedVisitRow,
  NormalizeResult,
  RecentVisitorSession,
  StoredOpenVisit,
} from "./types";
import {
  hasOpenVisitsForVisitor,
  readVisitCleanupDueAt,
} from "./visit-cleanup-query";
import { readTrafficVisitSnapshot as readTrafficVisitSnapshotFromDatabase } from "./visit-snapshot-reader";
import {
  getDurableObjectWebSockets,
  hasAuthorizedRealtimeViewer,
  isRealtimeUserId,
  REALTIME_LEASE_HEADER,
  REALTIME_LEASE_MAX_MS,
  REALTIME_USER_HEADER,
  rememberWebSocketLease,
  reserveRealtimeSnapshotRefresh,
  revokeRealtimeUserSockets,
  WEBSOCKET_ATTACHMENT_VERSION,
  type WebSocketAttachment,
  websocketCloseCode,
} from "./websocket-support";
const ENGINE_INIT_COOLDOWN_BASE_MS = 1_000;
const ENGINE_INIT_COOLDOWN_MAX_MS = 15_000;
const ALARM_INIT_RECOVERY_MAX_MS = 15 * 60_000;

export class IngestDurableObject extends DurableObject {
  private readonly doState: DurableObjectState;
  private readonly doEnv: Env;
  private engineReady: Promise<void> | undefined;
  private engineInitialized = false;
  private engineRetryAt: number | null = null;
  private engineRetryAttempts = 0;
  private lastInitError: unknown = null;
  private readonly sql: IngestSqlAccess;
  private logdo: LogDoEngine | null = null;
  private siteDeleted = false;
  private pendingDeletedCleanup = false;
  private readonly dictionaryIds = new Map<string, number>();
  private readonly sitePks = new Map<string, number>();
  private realtimeWidgetCache: {
    expiresAtMs: number;
    value: RealtimeWidgetAggregate;
  } | null = null;
  private activeNowCache: {
    readonly cutoffBucket: number;
    readonly expiresAtMs: number;
    readonly activeNow: number;
  } | null = null;
  private visitCleanupDueAt: number | null | undefined;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.doState = state;
    this.doEnv = env;
    this.sql = new IngestSqlAccess(state);
    // Auto responses are Durable Object state configuration rather than
    // per-connection state. Register them during reconstruction so an
    // application-level heartbeat remains handled while the object hibernates
    // and after the constructor runs again.
    this.configureWebSocketAutoResponse();
    // Only synchronous local initialization belongs in the constructor.
    // Migration may require paginated D1 reads, which must not hold the
    // platform's 30-second blockConcurrencyWhile gate.
    const marker = readMigrationMarker(instrumentLogDoStorage(state.storage));
    if (marker?.phase !== "v2") this.sql.initializeSchema();
  }

  /** Every data-bearing entry point awaits the same initialization. Unlike
   * blockConcurrencyWhile, this promise can await network preparation
   * without resetting the instance on the constructor gate's timeout. */
  private get schemaReady(): Promise<void> {
    return this.ensureEngineReady(false);
  }

  private ensureEngineReady(bypassCooldown = false): Promise<void> {
    if (this.engineReady) return this.engineReady;
    if (
      !bypassCooldown &&
      this.engineRetryAt !== null &&
      Date.now() < this.engineRetryAt
    ) {
      return Promise.reject(
        this.lastInitError ?? new Error("LogDO initialization cooldown active"),
      );
    }
    this.engineRetryAt = null;
    const ready = this.initializeEngine(bypassCooldown)
      .then(() => {
        this.engineInitialized = true;
        this.engineRetryAt = null;
        this.engineRetryAttempts = 0;
        this.lastInitError = null;
      })
      .catch((error) => {
        // Evict the rejected promise immediately so subsequent retries (and
        // alarms bypassing the request cooldown) re-attempt initialization.
        // Never serve a partially initialized engine or fall back on error.
        this.engineInitialized = false;
        if (this.engineReady === ready) this.engineReady = undefined;
        this.lastInitError = error;
        this.deferEngineTransition();
        throw error;
      });
    this.engineReady = ready;
    return ready;
  }

  private deferEngineTransition() {
    const delay = Math.min(
      ENGINE_INIT_COOLDOWN_MAX_MS,
      ENGINE_INIT_COOLDOWN_BASE_MS *
        2 ** Math.min(this.engineRetryAttempts++, 4),
    );
    this.engineRetryAt = Date.now() + delay;
  }

  private async scheduleInitRecoveryAlarm(
    logger: InvocationLogger,
    alarmInfo?: { retryCount?: number; isRetry?: boolean },
  ): Promise<void> {
    const now = Date.now();
    const retryCount = Math.max(0, alarmInfo?.retryCount ?? 0);
    const retryAt =
      now +
      Math.min(
        ALARM_INIT_RECOVERY_MAX_MS,
        D1_FLUSH_INTERVAL_MS * 2 ** Math.min(retryCount, 4),
      );
    const current = await this.getAlarm(logger);
    if (current === null || current <= now || current > retryAt) {
      await this.setAlarm(logger, retryAt);
      if (typeof this.doState.storage.sync === "function") {
        await this.doState.storage.sync();
      }
      logger.info("do.alarm.init_recovery_scheduled", {
        previousAlarmAt: current,
        targetAlarmAt: retryAt,
        retryCount,
        isRetry: Boolean(alarmInfo?.isRetry),
      });
    }
  }

  private async discardDeletedSiteStorage(fromAlarm: boolean): Promise<void> {
    try {
      await this.doState.storage.deleteAll();
      await this.doState.storage.deleteAlarm();
      if (typeof this.doState.storage.sync === "function") {
        await this.doState.storage.sync();
      }
      this.pendingDeletedCleanup = false;
    } catch (error) {
      this.pendingDeletedCleanup = true;
      if (!fromAlarm) {
        try {
          const logger =
            currentInvocationLogger() ??
            createInvocationLogger({ source: "do", trigger: "request" });
          await this.scheduleInitRecoveryAlarm(logger);
        } catch (scheduleError) {
          currentInvocationLogger()?.error(
            "do.deleted_cleanup.recovery_alarm_failed",
            errorLogData(scheduleError),
          );
        }
      }
      throw error;
    }
  }

  private async initializeEngine(fromAlarm = false): Promise<void> {
    const storage = instrumentLogDoStorage(this.doState.storage);
    // An earlier attempt may have constructed V2 or committed a V1
    // export before a later initialization step failed.
    this.logdo = null;
    this.siteDeleted = false;
    if (this.pendingDeletedCleanup) {
      await this.discardDeletedSiteStorage(fromAlarm);
      this.siteDeleted = true;
      return;
    }
    const marker = readMigrationMarker(storage);
    const name = this.doState.id?.name;
    if (name && marker && name !== marker.siteId)
      throw new Error("LogDO namespace site mismatch");
    // Some legacy wakeups have only the opaque object ID. Recover the
    // authoritative site from existing V1 rows, not a request payload.
    const siteId = marker?.siteId ?? name ?? this.readLegacySiteId();

    if (marker?.phase === "v2") {
      this.logdo = createLogDoRuntime(this.doState, this.doEnv, marker.siteId);
      await this.logdo.reconcile();
      return;
    }

    if (!siteId) {
      // A crash after committing the V1 marker but before scheduling the
      // exported pending work must not leave that work without an alarm.
      if (marker?.phase === "v1") {
        await this.reconcileAlarm(
          createInvocationLogger({ source: "do", trigger: "alarm" }),
          true,
        );
        await this.doState.storage.sync();
      }
      return;
    }
    try {
      const db = createDatabaseRuntime(this.doEnv.DB);
      const sitePk = await resolveSitePk(
        { env: this.doEnv, sitePks: this.sitePks },
        siteId,
      );
      // A deleted site's object has nothing to take over; discard remaining
      // local storage and alarms, then stay idle.
      if (
        (await readStreamReceipt(db, sitePk))?.epoch === DELETED_STREAM_EPOCH
      ) {
        await this.discardDeletedSiteStorage(fromAlarm);
        this.siteDeleted = true;
        return;
      }
      const prepared = await prepareV1Migration({
        db,
        siteId,
        sitePk,
        now: Date.now(),
        base: marker?.phase === "v1" ? marker : undefined,
      });
      importV1(storage, prepared, Date.now());
    } catch (error) {
      // A failed preparation/transaction leaves V1 authoritative.
      if (readMigrationMarker(storage)?.phase === "v2") throw error;
      console.warn("LogDO activation deferred", errorLogData(error));
      throw error;
    }
    await this.doState.storage.sync();
    this.logdo = createLogDoRuntime(this.doState, this.doEnv, siteId, true);
    await this.logdo.reconcile();
  }

  private readLegacySiteId(): string | undefined {
    // Read at most one row per table. The import transaction validates
    // every row's site ID before it commits.
    const sites = new Set<string>();
    for (const table of [
      "buffered_visits",
      "buffered_custom_events",
      "analytics_sessions",
    ]) {
      const row = this.sql.sqlOne<{ site_id: string }>(
        `SELECT site_id FROM ${table} LIMIT 1`,
      );
      if (row?.site_id) sites.add(row.site_id);
    }
    if (sites.size !== 1) return undefined;
    const site = [...sites][0]!;
    const id = this.doState.id;
    // Verify against the opaque namespace ID where available. A malformed
    // old namespace stays V1; never import one site's rows into another.
    if (
      !id ||
      typeof id.equals !== "function" ||
      !id.equals(this.doEnv.INGEST_DO.idFromName(site))
    )
      return undefined;
    return site;
  }

  private sqlRun(query: string, ...bindings: SqlBinding[]): number {
    return this.sql.sqlRun(query, ...bindings);
  }

  private readTrafficVisitSnapshot(
    siteId: string,
    visitId: string,
  ): TrafficVisitSnapshot | null {
    return readTrafficVisitSnapshotFromDatabase(this.sql, siteId, visitId);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const logger = createInvocationLogger({
      source: "do",
      trigger: "request",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    const doRoute =
      (
        {
          "/ws": "do.ws",
          "/realtime-revoke": "do.realtime_revoke",
          "/ingest": "do.ingest",
          "/snapshot": "do.snapshot",
          "/active": "do.active",
          "/widget-realtime": "do.widget_realtime",
          "/diagnostic": "do.diagnostic",
          "/reconcile": "do.reconcile",
          "/flush": "do.flush",
        } as Record<string, string>
      )[url.pathname] ?? "do.other";
    logger.setRouteKey(doRoute);
    logger.info("do.request.started");

    try {
      return await runWithInvocationLogger(logger, async () => {
        await logger.measure("do.schema_ready", () => this.schemaReady);
        const response = await logger.measure("do.fetch.handler", () =>
          this.handleRequest(request, url, logger),
        );
        logger.setRequest({
          route: url.pathname,
          method: request.method,
          status: response.status,
          outcome: response.status >= 400 ? "error" : "ok",
        });
        return response;
      });
    } catch (error) {
      logger.error("do.request.unhandled_error", errorLogData(error));
      logger.setRequest({
        route: url.pathname,
        method: request.method,
        status: 500,
        outcome: "error",
      });
      throw error;
    } finally {
      logger.info("do.request.completed");
      logger.emit();
    }
  }

  private async handleRequest(
    request: Request,
    url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    if (url.pathname === "/ws") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.handleWebSocket(request, url, logger);
    }

    if (url.pathname === "/realtime-revoke" && request.method === "POST") {
      const userId = request.headers.get(REALTIME_USER_HEADER);
      if (!isRealtimeUserId(userId))
        return new Response("Invalid user", { status: 400 });
      const result = revokeRealtimeUserSockets(this.doState, userId);
      return jsonResponse({ ok: result.failed === 0, ...result });
    }

    if (url.pathname === "/ingest" && request.method === "POST") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.logdo
        ? this.logdo.ingest(request)
        : new Response("Ingest namespace unavailable", {
            status: 503,
            headers: { "retry-after": "60" },
          });
    }

    if (url.pathname === "/events" && request.method === "POST") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      // Trusted server events need the LogDO WAL; the V1 engine has none.
      return this.logdo
        ? this.logdo.ingestEvents(request)
        : new Response("Server events require the LogDO engine", {
            status: 503,
            headers: { "retry-after": "60" },
          });
    }

    if (url.pathname === "/snapshot" && request.method === "GET") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.logdo
        ? this.logdo.snapshot(url)
        : this.handleSnapshot(url, logger);
    }

    if (url.pathname === "/active" && request.method === "GET") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.logdo ? this.logdo.active() : this.handleActive(logger);
    }
    if (url.pathname === "/widget-realtime" && request.method === "GET") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.logdo
        ? this.logdo.widget()
        : this.handleWidgetRealtime(logger);
    }

    if (url.pathname === "/diagnostic" && request.method === "GET") {
      if (this.siteDeleted) {
        return new Response("Site deleted", { status: 410 });
      }
      return this.logdo
        ? this.logdo.diagnostic()
        : this.handleDiagnostic(logger);
    }

    if (url.pathname === "/reconcile" && request.method === "POST") {
      if (this.siteDeleted) {
        return jsonResponse({ ok: true });
      }
      const includeDiagnostic =
        url.searchParams.get("diagnostic") === "summary";
      if (this.logdo) return this.logdo.reconcile(includeDiagnostic);
      logger.info("do.alarm.reconcile_internal_started");
      await this.reconcileAlarm(logger);
      logger.info("do.alarm.reconcile_internal_completed");
      if (includeDiagnostic) {
        try {
          // LIMIT inside the subquery bounds SQLite row reads even for large
          // legacy buffers. Do not invoke the detailed diagnostic in that case.
          const visits = this.sql.measuredSqlOne<{ c: number }>(
            logger,
            "SELECT COUNT(*) AS c FROM (SELECT 1 FROM buffered_visits LIMIT 257)",
          )?.c;
          const events = this.sql.measuredSqlOne<{ c: number }>(
            logger,
            "SELECT COUNT(*) AS c FROM (SELECT 1 FROM buffered_custom_events LIMIT 257)",
          )?.c;
          if (
            typeof visits === "number" &&
            typeof events === "number" &&
            visits + events <= 256
          ) {
            const response = await this.handleDiagnostic(logger);
            const d = (await response.json()) as DoDiagnosticPayload;
            const metrics = {
              bufferedVisits: d.visits.total,
              dirtyVisits: d.visits.dirty.total,
              bufferedCustomEvents: d.customEvents.total,
              openStale: d.visits.open.stale,
              openTimedOut: d.visits.open.timedOut,
              openHardAged: d.visits.open.hardAged,
              openFutureSkewed: d.visits.open.futureSkewed,
              stuckDirtyVisits: d.visits.dirty.stuck,
              dirtyCustomEvents: d.customEvents.dirty,
              stuckDirtyCustomEvents: d.customEvents.stuck,
              v1MaxRowFlushAttempts: Math.max(
                d.visits.dirty.maxFlushAttempts,
                d.customEvents.maxFlushAttempts,
              ),
              alarmMissing: Number(
                d.alarm.nextDueAt !== null && d.alarm.scheduledAt === null,
              ),
              alarmOverdueMs:
                d.alarm.scheduledAt === null
                  ? 0
                  : Math.max(0, d.snapshotAt - d.alarm.scheduledAt),
            };
            return jsonResponse({
              ok: true,
              diagnostic: { engine: "v1", complete: true, metrics },
            });
          }
        } catch {
          /* The ordinary reconcile has already succeeded. */
        }
        return jsonResponse({
          ok: true,
          diagnostic: { engine: "v1", complete: false, metrics: {} },
        });
      }
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/flush" && request.method === "POST") {
      if (this.siteDeleted) {
        return jsonResponse({ ok: true });
      }
      const force =
        this.doEnv.INSIGHTFLARE_E2E === "1" &&
        url.searchParams.get("force") === "1";
      if (this.logdo) {
        if (force) return this.logdo.forceFlush();
        await this.logdo.manualFlush();
        return jsonResponse({ ok: true });
      }
      logger.info("do.flush.manual_started");
      await this.runMaintenance(logger, force);
      await this.reconcileAlarm(logger, true);
      logger.info("do.flush.manual_completed");
      return jsonResponse({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(alarmInfo?: {
    retryCount?: number;
    isRetry?: boolean;
  }): Promise<void> {
    const logger = createInvocationLogger({
      source: "do",
      trigger: "alarm",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    logger.setRouteKey("do.alarm");
    logger.info("do.alarm.started");
    try {
      await runWithInvocationLogger(logger, async () => {
        await logger.measure("do.schema_ready", () =>
          this.ensureEngineReady(true),
        );
        logger.info("do.alarm.invocation", {
          retryCount: alarmInfo?.retryCount ?? 0,
          isRetry: Boolean(alarmInfo?.isRetry),
        });
        if (this.siteDeleted) {
          return;
        }
        if (this.logdo) {
          await logger.measure("do.maintenance", () => this.logdo!.alarm());
          return;
        }
        await logger.measure("do.maintenance", () =>
          this.runMaintenance(logger),
        );
        await this.reconcileAlarm(logger, true, alarmInfo);
      });
    } catch (error) {
      try {
        if (error instanceof StreamEpochFencedError || this.siteDeleted) {
          // A fenced or deleted isolate must never write a replacement alarm.
        } else if (!this.engineInitialized) {
          // Initialization failed inside alarm(); persist a bounded recovery
          // alarm before preserving the original error for platform retries.
          await this.scheduleInitRecoveryAlarm(logger, alarmInfo);
        } else {
          // The alarm platform retries a rejected invocation, but the current
          // alarm may already have been consumed.  Reconcile the remaining
          // backlog as a bounded, one-shot retry before preserving the original
          // maintenance failure for the platform.
          await runWithInvocationLogger(logger, () =>
            this.logdo
              ? this.logdo.reconcile()
              : this.reconcileAlarm(logger, true, alarmInfo, true),
          );
        }
      } catch (reconcileError) {
        // A storage failure while scheduling recovery must not hide the
        // maintenance error that caused this invocation to fail.
        logger.error("do.alarm.reconcile_failed", errorLogData(reconcileError));
      }
      logger.error("do.alarm.failed", errorLogData(error));
      throw error;
    } finally {
      logger.info("do.alarm.completed");
      logger.emit();
    }
  }

  // Legacy fixture seeding only. Public/internal ingress never routes here.
  private async handleIngest(
    request: Request,
    logger: InvocationLogger,
  ): Promise<Response> {
    let envelope: IngestEnvelopePayload;
    try {
      envelope = (await logger.measure("do.request_body_read", () =>
        request.json(),
      )) as IngestEnvelopePayload;
    } catch {
      logger.warn("do.ingest.bad_request");
      return new Response("Bad Request", { status: 400 });
    }

    const traceId = envelope.trace?.id || "";
    logger.setTraceId(traceId || undefined);
    logger.info("do.ingest.received");

    const normalized = await logger.measure("do.ingest.normalize", () =>
      this.normalizeRecord(envelope),
    );
    const record = normalized.record;
    if (!record) {
      if (
        normalized.reason === "waiting_for_visit" &&
        normalized.detail?.buffered === true
      ) {
        await logger.measure("do.alarm.reconcile_waiting", () =>
          this.reconcileAlarm(logger),
        );
      }
      logger.warn(`do.ingest.ignored.${normalized.reason || "unknown"}`);
      return new Response(`ignored:${normalized.reason || "unknown"}`, {
        status: 202,
      });
    }

    // Any accepted record can change the active visitor projection. The
    // one-second /active cache is only a derived read optimization.
    // Keep the 15s public-widget aggregate cache across individual ingest writes.
    // Otherwise a busy site would recompute it for each embedded widget.
    this.activeNowCache = null;

    if (record.kind === "pageview") {
      await logger.measure("do.ingest.pageview", () =>
        this.handlePageview(record, logger),
      );
    } else if (record.kind === "leave") {
      await logger.measure("do.ingest.leave", () =>
        this.handleLeave(record, logger),
      );
    } else if (record.kind === "visibility") {
      await logger.measure("do.ingest.visibility", () =>
        this.handleVisibility(record, logger),
      );
    } else if (record.kind === "identify") {
      await logger.measure("do.ingest.identify", () =>
        this.handleIdentify(record, logger),
      );
    } else {
      await logger.measure("do.ingest.custom_event", () =>
        this.handleCustomEvent(record, logger),
      );
    }

    await logger.measure("do.alarm.reconcile", () =>
      this.reconcileAlarm(logger),
    );
    logger.info("do.ingest.completed");
    return new Response("ok", { status: 202 });
  }

  private async handleWebSocket(
    request: Request,
    url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected websocket upgrade", { status: 426 });
    }

    // Only the private Worker handshake mints this internal lease.
    const now = Date.now();
    const leaseUntilMs = Number(request.headers.get(REALTIME_LEASE_HEADER));
    const userId = request.headers.get(REALTIME_USER_HEADER);
    if (
      !isRealtimeUserId(userId) ||
      !Number.isSafeInteger(leaseUntilMs) ||
      leaseUntilMs <= now ||
      leaseUntilMs > now + REALTIME_LEASE_MAX_MS + 5_000
    ) {
      return new Response("Unauthorized", { status: 401 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const protocol = resolveSnapshotProtocol(url.searchParams.get("snapshot"));
    const firstViewer =
      this.logdo !== null &&
      !hasAuthorizedRealtimeViewer(
        getDurableObjectWebSockets(this.doState),
        now,
      );
    this.doState.acceptWebSocket(server);
    server.serializeAttachment({
      version: WEBSOCKET_ATTACHMENT_VERSION,
      connectedAtMs: now,
      leaseUntilMs,
      userId,
      ...(protocol === COMPACT_SNAPSHOT_PROTOCOL
        ? { lastSnapshotAtMs: now }
        : {}),
    } satisfies WebSocketAttachment);
    rememberWebSocketLease(server, leaseUntilMs);
    // Schedule durably before returning the upgrade, but do not await D1.
    // All following connections observe the registered authorized socket.
    if (firstViewer && this.logdo) await this.logdo.viewerConnected();
    logger.info("do.websocket.connected");
    if (
      await logger.measure("do.websocket.initial_snapshot", () =>
        this.pushInitialSnapshotToSocket(server, logger, protocol),
      )
    ) {
      logger.info("do.websocket.snapshot_sent");
    } else {
      logger.error("do.websocket.snapshot_failed");
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  private configureWebSocketAutoResponse(): void {
    const setAutoResponse = this.doState.setWebSocketAutoResponse;
    const pairConstructor = (
      globalThis as typeof globalThis & {
        WebSocketRequestResponsePair?: new (
          request: string,
          response: string,
        ) => unknown;
      }
    ).WebSocketRequestResponsePair;
    if (
      typeof setAutoResponse !== "function" ||
      typeof pairConstructor !== "function"
    ) {
      return;
    }
    setAutoResponse.call(
      this.doState,
      new pairConstructor("ping", "pong") as WebSocketRequestResponsePair,
    );
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (
      message !== REALTIME_REFRESH_SNAPSHOT ||
      !reserveRealtimeSnapshotRefresh(socket, Date.now())
    )
      return;
    const logger = createInvocationLogger({
      source: "do",
      trigger: "websocket",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    logger.setRouteKey("do.websocket.snapshot_refresh");
    let ok = false;
    try {
      await runWithInvocationLogger(logger, async () => {
        await this.schemaReady;
        if (this.siteDeleted) {
          try {
            socket.close(1000, "Site deleted");
          } catch {
            // no-op
          }
          ok = true;
          return;
        }
        ok = await logger.measure("do.websocket.refresh_snapshot", () =>
          this.pushInitialSnapshotToSocket(
            socket,
            logger,
            COMPACT_SNAPSHOT_PROTOCOL,
          ),
        );
      });
    } catch (error) {
      logger.error("do.websocket.snapshot_refresh_failed", errorLogData(error));
    } finally {
      logger.setRequest({
        route: "/ws",
        method: "WEBSOCKET",
        status: ok ? 200 : 500,
        outcome: ok ? "ok" : "error",
      });
      logger.emit();
    }
  }

  webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): void {
    this.emitWebSocketLifecycle(
      "do.websocket.closed",
      this.webSocketConnectedAt(socket),
      { code },
    );
    // The project's compatibility date predates the runtime's automatic
    // Close-frame reply. Complete the handshake explicitly so an otherwise
    // clean peer close is not surfaced as an abnormal 1006 close.
    try {
      socket.close(websocketCloseCode(code), reason);
    } catch {
      // The runtime may already have closed the socket by the time the
      // hibernation callback is delivered, or the reason may exceed the
      // WebSocket close-frame limit. Try the runtime's default normal close.
      try {
        socket.close();
      } catch {
        // no-op
      }
    }
  }

  webSocketError(socket: WebSocket, _error: unknown): void {
    this.emitWebSocketLifecycle(
      "do.websocket.error",
      this.webSocketConnectedAt(socket),
    );
    try {
      socket.close();
    } catch {
      // no-op
    }
  }

  private webSocketConnectedAt(socket: WebSocket): number {
    try {
      const attachment =
        socket.deserializeAttachment() as Partial<WebSocketAttachment> | null;
      if (
        attachment?.version === WEBSOCKET_ATTACHMENT_VERSION &&
        typeof attachment.connectedAtMs === "number" &&
        Number.isFinite(attachment.connectedAtMs)
      ) {
        return attachment.connectedAtMs;
      }
    } catch {
      // Older connections may not have an attachment. Use a zero-duration
      // fallback rather than making lifecycle logging break close handling.
    }
    return Date.now();
  }

  private emitWebSocketLifecycle(
    event: "do.websocket.closed" | "do.websocket.error",
    connectedAt: number,
    data?: { code: number },
  ): void {
    const logger = createInvocationLogger({
      source: "do",
      trigger: "websocket",
      waitUntil: (work) => this.doState.waitUntil(work),
    });
    registerInvocationMetrics(this.doEnv, logger);
    logger.setRouteKey("do.websocket");
    logger.setRequest({
      route: "/ws",
      method: "WEBSOCKET",
      status: event === "do.websocket.error" ? 500 : 101,
      outcome: event === "do.websocket.error" ? "error" : "ok",
    });
    logger.setPerformance({
      webSocketDurationMs: Math.max(0, Math.round(Date.now() - connectedAt)),
    });
    if (event === "do.websocket.error") {
      logger.error(event);
    } else {
      logger.info(event, data);
    }
    logger.emit();
  }

  private async handleSnapshot(
    url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    const { fromMs, toMs, limit } = snapshotQueryParams(url);
    const cutoffMs = Date.now() - ACTIVE_NOW_WINDOW_MS;
    const events = await logger.measure(
      "do.snapshot.realtime_events",
      async () =>
        readRecentRealtimeEvents(
          {
            sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
              this.sql.measuredSqlAll<T>(logger, query, ...bindings),
          },
          fromMs,
          toMs,
          limit,
        ),
    );
    const visits = await logger.measure(
      "do.snapshot.realtime_visits",
      async () =>
        readActiveRealtimeVisits(
          {
            sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
              this.sql.measuredSqlAll<T>(logger, query, ...bindings),
          },
          cutoffMs,
        ),
    );
    const activeNow = new Set(
      visits
        .map((visit) => visit.visitorId)
        .filter((visitorId) => visitorId !== null && visitorId !== undefined),
    ).size;

    return jsonResponse({
      ok: true,
      buffered: 0,
      activeNow,
      events,
      visits,
    });
  }

  private async handleWidgetRealtime(
    logger: InvocationLogger,
  ): Promise<Response> {
    const now = Date.now();
    const cached = this.realtimeWidgetCache;
    if (cached && now < cached.expiresAtMs) {
      return jsonResponse({ ok: true, ...cached.value });
    }
    const value = await logger.measure(
      "do.widget_realtime.aggregate",
      async () =>
        readRealtimeWidgetAggregate(
          {
            sqlAll: <T>(query: string, ...bindings: number[]) =>
              this.sql.measuredSqlAll<T>(logger, query, ...bindings),
          },
          now,
        ),
    );
    this.realtimeWidgetCache = { expiresAtMs: now + 15_000, value };
    return jsonResponse({ ok: true, ...value });
  }

  private async handleActive(logger: InvocationLogger): Promise<Response> {
    const now = Date.now();
    const cutoffMs = now - ACTIVE_NOW_WINDOW_MS;
    const cutoffBucket = Math.floor(cutoffMs / 1000);
    const cached = this.activeNowCache;
    const activeNow =
      cached && cached.cutoffBucket === cutoffBucket && now < cached.expiresAtMs
        ? cached.activeNow
        : await logger.measure("do.active.visits", async () => {
            const visits = readActiveRealtimeVisits(
              {
                sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
                  this.sql.measuredSqlAll<T>(logger, query, ...bindings),
              },
              cutoffMs,
            );
            const value = new Set(
              visits
                .map((visit) => visit.visitorId)
                .filter(
                  (visitorId) => visitorId !== null && visitorId !== undefined,
                ),
            ).size;
            this.activeNowCache = {
              cutoffBucket,
              expiresAtMs: now + 1_000,
              activeNow: value,
            };
            return value;
          });

    return jsonResponse({ ok: true, activeNow });
  }

  private async handleDiagnostic(logger: InvocationLogger): Promise<Response> {
    return logger.measure("do.diagnostic", () =>
      handleIngestDiagnostic({
        sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlAll<T>(logger, query, ...bindings),
        sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlOne<T>(logger, query, ...bindings),
        getAlarm: () => this.getAlarm(logger),
      }),
    );
  }

  private async getAlarm(logger: InvocationLogger): Promise<number | null> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmGets");
    return this.doState.storage.getAlarm();
  }

  private async setAlarm(logger: InvocationLogger, at: number): Promise<void> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmSets");
    await this.doState.storage.setAlarm(at);
  }

  private async deleteAlarm(logger: InvocationLogger): Promise<void> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmDeletes");
    await this.doState.storage.deleteAlarm();
  }

  private bufferStoreContext() {
    const logger = currentInvocationLogger();
    return {
      env: logger ? instrumentEnv(this.doEnv, logger) : this.doEnv,
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.sqlAll<T>(query, ...bindings),
      sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.sqlOne<T>(query, ...bindings),
      sqlRun: (query: string, ...bindings: SqlBinding[]) =>
        this.sqlRun(query, ...bindings),
    };
  }

  private async normalizeRecord(
    envelope: IngestEnvelopePayload,
  ): Promise<NormalizeResult> {
    return normalizeIngestRecord(envelope, {
      env: this.doEnv,
      getVisitContext: this.getVisitContext.bind(this),
      findRecentVisitorSession: this.findRecentVisitorSession.bind(this),
      insertBufferedCustomEvent: this.insertBufferedCustomEvent.bind(this),
    });
  }

  private async handlePageview(
    record: NormalizedPageview,
    logger: InvocationLogger,
  ): Promise<void> {
    const now = toUnixSeconds(record.receivedAt);
    const previousVisit =
      record.previousVisitId && record.previousVisitStartedAt !== null
        ? this.readTrafficVisitSnapshot(record.siteId, record.previousVisitId)
        : null;

    if (record.previousVisitId && record.previousVisitStartedAt !== null) {
      const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
      const durationMs = Math.max(
        0,
        record.startedAt - record.previousVisitStartedAt,
      );
      const closedPrevious = this.sqlRun(
        `
          UPDATE buffered_visits
          SET status = 'complete',
              last_activity_at = ?,
              hidden_at = NULL,
              ended_at = ?,
              finalized_at = ?,
              duration_ms = ?,
              duration_source = 'server',
              dirty = 1,
              buffer_revision = buffer_revision + 1,
              flush_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              next_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              updated_at = ?
          WHERE visit_id = ? AND status IN ('open', 'hidden_pending')
        `,
        record.startedAt,
        record.startedAt,
        record.startedAt,
        durationMs,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        now,
        record.previousVisitId,
      );
      if (closedPrevious > 0) {
        writeTrafficVisitFinalizedFact(
          this.doEnv,
          {
            visit:
              previousVisit ??
              pageviewTrafficSnapshot(
                record,
                record.previousVisitId,
                record.previousVisitStartedAt,
              ),
            receivedAt: record.receivedAt,
            endedAt: record.startedAt,
            durationMs,
            durationSource: "server",
            exitReason: "route_change",
          },
          logger,
        );
        this.pushDurationFinalization(
          record.previousVisitId,
          record.previousVisitStartedAt,
          durationMs,
        );
        logger.info("do.ingest.previous_visit_closed");
      }
    }

    const inserted = await this.insertVisit(record);
    if (!inserted) {
      logger.info("do.ingest.pageview_duplicate");
      return;
    }
    logger.info("do.ingest.pageview_buffered");
    let sessionPageIndex = 1;
    try {
      const sessionState = advanceAnalyticsSession(this.bufferStoreContext(), {
        siteId: record.siteId,
        sessionId: record.sessionId,
        visitorId: record.visitorId,
        startedAt: record.startedAt,
        pathname: record.pathname,
        visitId: record.visitId,
        sessionWindowMs: resolveSessionWindowMinutes(this.doEnv) * 60 * 1000,
      });
      sessionPageIndex = sessionState.pageCount;
    } catch {
      logger.warn("do.ingest.session_state_failed");
    }
    writeTrafficPageviewFact(
      this.doEnv,
      { record, sessionPageIndex, sessionViewCount: sessionPageIndex },
      logger,
    );
    await this.advanceWaitingCustomEvents(record.siteId, record.visitId);
    await this.pushRealtimeRecord({
      id: record.visitId,
      eventType: "visit",
      eventKind: "pageview",
      eventAt: record.startedAt,
      siteId: record.siteId,
      traceId: record.traceId,
      receivedAt: record.receivedAt,
      visitId: record.visitId,
      sessionId: record.sessionId,
      startedAt: record.startedAt,
      previousVisitId: record.previousVisitId,
      previousVisitStartedAt: record.previousVisitStartedAt,
      pathname: record.pathname,
      queryString: record.queryString,
      hash: record.hashFragment,
      title: record.title,
      hostname: record.hostname,
      referrerUrl: record.referrerUrl,
      referrerHost: record.referrerHost,
      utmSource: record.utmSource,
      utmMedium: record.utmMedium,
      utmCampaign: record.utmCampaign,
      utmTerm: record.utmTerm,
      utmContent: record.utmContent,
      visitorId: record.visitorId,
      userId: record.userId,
      userName: record.userName,
      isEU: record.isEU,
      country: record.country,
      region: record.region,
      regionCode: record.regionCode,
      city: record.city,
      continent: record.continent,
      postalCode: record.postalCode,
      metroCode: record.metroCode,
      timezone: record.timezone,
      organization: record.asOrganization,
      uaRaw: record.uaRaw,
      browser: record.browser,
      browserVersion: record.browserVersion,
      os: record.os,
      osVersion: record.osVersion,
      deviceType: record.deviceType,
      screenWidth: record.screenWidth,
      screenHeight: record.screenHeight,
      language: record.language,
      status: "open",
      visibilityState: "visible",
      latitude: record.latitude,
      longitude: record.longitude,
    });
    await this.pushBufferedCustomEventsForVisit(record, logger);
  }

  private async advanceWaitingCustomEvents(
    siteId: string,
    visitId: string,
  ): Promise<void> {
    const visit = this.sql.sqlOne<{ flushDueAt: number | null }>(
      `
        SELECT flush_due_at AS flushDueAt
        FROM buffered_visits
        WHERE site_id = ? AND visit_id = ?
        LIMIT 1
      `,
      siteId,
      visitId,
    );
    if (!visit || visit.flushDueAt === null) return;

    this.sqlRun(
      `
        UPDATE buffered_custom_events
        SET flush_due_at = CASE
              WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN next_due_at IS NULL OR next_due_at > ? THEN ?
              ELSE next_due_at
            END,
            flush_attempts = 0,
            last_flush_error = NULL
        WHERE site_id = ?
          AND visit_id = ?
          AND dirty = 1
          AND last_flush_error = 'waiting_for_visit'
      `,
      visit.flushDueAt,
      visit.flushDueAt,
      visit.flushDueAt,
      visit.flushDueAt,
      siteId,
      visitId,
    );
  }

  private async pushBufferedCustomEventsForVisit(
    record: NormalizedPageview,
    logger?: InvocationLogger,
  ): Promise<void> {
    const pendingEvents = this.sql.sqlAll<{
      eventId: string;
      eventAt: number;
      receivedAt: number;
      sequence: number;
      eventName: string;
      eventDataJson: string;
      userId: string;
    }>(
      `
        SELECT
          event_id AS eventId,
          occurred_at AS eventAt,
          received_at AS receivedAt,
          sequence,
          event_name AS eventName,
          event_data_json AS eventDataJson,
          user_id AS userId
        FROM buffered_custom_events
        WHERE site_id = ? AND visit_id = ?
        ORDER BY occurred_at ASC, created_at ASC
      `,
      record.siteId,
      record.visitId,
    );

    for (const pending of pendingEvents) {
      writeEventAnalyticsPoint(
        this.doEnv,
        {
          ...record,
          kind: "custom_event",
          eventId: pending.eventId,
          sequence: pending.sequence,
          receivedAt: pending.receivedAt,
          eventAt: pending.eventAt,
          eventName: pending.eventName,
          eventDataJson: pending.eventDataJson,
          userId: pending.userId || record.userId,
        },
        logger,
      );
      if (getDurableObjectWebSockets(this.doState).length === 0) continue;
      await this.pushRealtimeRecord({
        id: pending.eventId,
        eventType: pending.eventName,
        eventKind: "custom_event",
        eventAt: pending.eventAt,
        siteId: record.siteId,
        traceId: record.traceId,
        receivedAt: pending.receivedAt,
        sequence: pending.sequence,
        eventId: pending.eventId,
        eventName: pending.eventName,
        eventDataJson: pending.eventDataJson,
        visitId: record.visitId,
        sessionId: record.sessionId,
        startedAt: record.startedAt,
        pathname: record.pathname,
        queryString: record.queryString,
        hash: record.hashFragment,
        title: record.title,
        hostname: record.hostname,
        referrerUrl: record.referrerUrl,
        referrerHost: record.referrerHost,
        utmSource: record.utmSource,
        utmMedium: record.utmMedium,
        utmCampaign: record.utmCampaign,
        utmTerm: record.utmTerm,
        utmContent: record.utmContent,
        visitorId: record.visitorId,
        userId: pending.userId || record.userId,
        userName: record.userName,
        isEU: record.isEU,
        country: record.country,
        region: record.region,
        regionCode: record.regionCode,
        city: record.city,
        continent: record.continent,
        postalCode: record.postalCode,
        metroCode: record.metroCode,
        timezone: record.timezone,
        organization: record.asOrganization,
        uaRaw: record.uaRaw,
        browser: record.browser,
        browserVersion: record.browserVersion,
        os: record.os,
        osVersion: record.osVersion,
        deviceType: record.deviceType,
        screenWidth: record.screenWidth,
        screenHeight: record.screenHeight,
        language: record.language,
        status: "open",
        visibilityState: "visible",
        latitude: record.latitude,
        longitude: record.longitude,
      });
    }
  }

  private async handleLeave(
    record: NormalizedLeave,
    logger: InvocationLogger,
  ): Promise<void> {
    if (record.performanceOnly) {
      // A performance snapshot never closes the Visit. The V1 fallback engine
      // has no per-Visit revision guard; the last report received wins.
      if (record.performance)
        await this.attachPerformanceToVisit(
          record.siteId,
          record.performanceVisitId,
          record.performance,
          record.receivedAt,
        );
      logger.info("do.ingest.performance_snapshot");
      return;
    }
    const visit = this.sql.sqlOne<{
      visitId: string;
      startedAt: number;
      visitorId: string;
      siteId: string;
      sessionId: string;
      pathname: string;
      queryString: string;
      hash: string;
      title: string;
      hostname: string;
      referrerUrl: string;
      referrerHost: string;
      utmSource: string;
      utmMedium: string;
      utmCampaign: string;
      utmTerm: string;
      utmContent: string;
      userId: string;
      userName: string;
      isEU: number;
      country: string;
      region: string;
      regionCode: string;
      city: string;
      continent: string;
      postalCode: string;
      metroCode: string;
      timezone: string;
      organization: string;
      uaRaw: string;
      browser: string;
      browserVersion: string;
      os: string;
      osVersion: string;
      deviceType: string;
      language: string;
      screenWidth: number | null;
      screenHeight: number | null;
      endedAt: number | null;
      finalizedAt: number | null;
      durationMs: number | null;
      durationSource: string;
      exitReason: string;
      screenSize: string;
      latitude: number | null;
      longitude: number | null;
      perfTtfbMs: number | null;
      perfFcpMs: number | null;
      perfLcpMs: number | null;
      perfCls: number | null;
      perfInpMs: number | null;
      status: string;
      hiddenAt: number | null;
    }>(
      `
        SELECT visit_id AS visitId, started_at AS startedAt, visitor_id AS visitorId, site_id AS siteId,
               session_id AS sessionId, pathname, query_string AS queryString,
               hash_fragment AS hash, title, hostname,
               referrer_url AS referrerUrl, referrer_host AS referrerHost,
               utm_source AS utmSource, utm_medium AS utmMedium,
               utm_campaign AS utmCampaign, utm_term AS utmTerm,
               utm_content AS utmContent,
               user_id AS userId, user_name AS userName, is_eu AS isEU,
               country, region, region_code AS regionCode, city, continent, timezone,
               postal_code AS postalCode, metro_code AS metroCode,
               as_organization AS organization, ua_raw AS uaRaw,
               browser, browser_version AS browserVersion, os, os_version AS osVersion,
               device_type AS deviceType, language,
               screen_width AS screenWidth, screen_height AS screenHeight,
               CASE
                 WHEN screen_width IS NOT NULL AND screen_height IS NOT NULL
                   THEN CAST(screen_width AS TEXT) || 'x' || CAST(screen_height AS TEXT)
                 ELSE ''
               END AS screenSize,
               latitude, longitude, ended_at AS endedAt, finalized_at AS finalizedAt,
               duration_ms AS durationMs, duration_source AS durationSource,
               exit_reason AS exitReason,
               perf_ttfb_ms AS perfTtfbMs, perf_fcp_ms AS perfFcpMs,
               perf_lcp_ms AS perfLcpMs, perf_cls AS perfCls,
               perf_inp_ms AS perfInpMs,
               status, hidden_at AS hiddenAt
        FROM buffered_visits
        WHERE site_id = ? AND visit_id = ? AND status IN ('open', 'hidden_pending')
        LIMIT 1
      `,
      record.siteId,
      record.visitId,
    );

    let closedVisit = false;
    let closedLeaveAt = record.leaveAt;
    let closedDurationMs: number | null = null;
    let closedDurationSource = "";
    let closedExitReason = "";
    if (visit) {
      const reportedLeaveAt = Math.max(record.leaveAt, visit.startedAt);
      const hiddenAt =
        typeof visit.hiddenAt === "number"
          ? Math.max(visit.hiddenAt, visit.startedAt)
          : null;
      const useHiddenFallback =
        hiddenAt !== null && reportedLeaveAt - hiddenAt > HIDDEN_LEAVE_GRACE_MS;
      const leaveAt = useHiddenFallback ? hiddenAt : reportedLeaveAt;
      closedLeaveAt = leaveAt;
      const durationMs = Math.max(0, leaveAt - visit.startedAt);
      const durationSource = useHiddenFallback ? "hidden" : "server";
      const exitReason = useHiddenFallback
        ? "hidden_timeout"
        : record.exitReason || "pagehide";
      const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
      closedDurationMs = durationMs;
      closedDurationSource = durationSource;
      closedExitReason = exitReason;

      const rowsWritten = this.sqlRun(
        `
          UPDATE buffered_visits
          SET status = 'complete',
              last_activity_at = ?,
              hidden_at = NULL,
              ended_at = ?,
              finalized_at = ?,
              duration_ms = ?,
              duration_source = ?,
              exit_reason = ?,
              dirty = 1,
              buffer_revision = buffer_revision + 1,
              flush_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              next_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              updated_at = ?
          WHERE visit_id = ? AND status IN ('open', 'hidden_pending')
        `,
        leaveAt,
        leaveAt,
        leaveAt,
        durationMs,
        durationSource,
        exitReason,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        toUnixSeconds(record.receivedAt),
        visit.visitId,
      );
      closedVisit = rowsWritten > 0;
      logger.info(
        closedVisit ? "do.ingest.leave_closed" : "do.ingest.leave_race_lost",
      );
    }

    if (record.performance) {
      await this.attachPerformanceToVisit(
        record.siteId,
        record.performanceVisitId,
        record.performance,
        record.receivedAt,
      );
    }

    if (!visit || !closedVisit) {
      logger.info("do.ingest.leave_ignored");
      return;
    }

    writeTrafficVisitFinalizedFact(
      this.doEnv,
      {
        visit: {
          siteId: visit.siteId,
          visitId: visit.visitId,
          visitorId: visit.visitorId,
          sessionId: visit.sessionId,
          startedAt: visit.startedAt,
          pathname: visit.pathname,
          queryString: visit.queryString,
          hashFragment: visit.hash,
          title: visit.title,
          hostname: visit.hostname,
          referrerUrl: visit.referrerUrl,
          referrerHost: visit.referrerHost,
          utmSource: visit.utmSource,
          utmMedium: visit.utmMedium,
          utmCampaign: visit.utmCampaign,
          utmTerm: visit.utmTerm,
          utmContent: visit.utmContent,
          region: visit.region,
          city: visit.city,
          continent: visit.continent,
          country: visit.country,
          regionCode: visit.regionCode,
          postalCode: visit.postalCode,
          metroCode: visit.metroCode,
          timezone: visit.timezone,
          asOrganization: visit.organization,
          browser: visit.browser,
          browserVersion: visit.browserVersion,
          os: visit.os,
          osVersion: visit.osVersion,
          deviceType: visit.deviceType,
          language: visit.language,
          latitude: visit.latitude,
          longitude: visit.longitude,
          screenWidth: visit.screenWidth,
          screenHeight: visit.screenHeight,
          perfTtfbMs: record.performance?.ttfb ?? visit.perfTtfbMs,
          perfFcpMs: record.performance?.fcp ?? visit.perfFcpMs,
          perfLcpMs: record.performance?.lcp ?? visit.perfLcpMs,
          perfCls: record.performance?.cls ?? visit.perfCls,
          perfInpMs: record.performance?.inp ?? visit.perfInpMs,
        },
        receivedAt: record.receivedAt,
        endedAt: closedLeaveAt,
        durationMs: closedDurationMs,
        durationSource: closedDurationSource,
        exitReason: closedExitReason,
      },
      logger,
    );

    this.pushDurationFinalization(
      visit.visitId,
      visit.startedAt,
      closedDurationMs,
    );
    if (!hasOpenVisitsForVisitor(this.sql, visit.siteId, visit.visitorId)) {
      await this.pushRealtimeRecord({
        id: `leave:${visit.visitId}`,
        eventType: WS_PRESENCE_LEAVE_EVENT,
        eventKind: "leave",
        eventAt: closedLeaveAt,
        siteId: visit.siteId,
        receivedAt: record.receivedAt,
        visitId: visit.visitId,
        sessionId: visit.sessionId,
        startedAt: visit.startedAt,
        pathname: visit.pathname,
        queryString: visit.queryString,
        hash: visit.hash,
        title: visit.title,
        hostname: visit.hostname,
        referrerUrl: visit.referrerUrl,
        referrerHost: visit.referrerHost,
        utmSource: visit.utmSource,
        utmMedium: visit.utmMedium,
        utmCampaign: visit.utmCampaign,
        utmTerm: visit.utmTerm,
        utmContent: visit.utmContent,
        visitorId: visit.visitorId,
        userId: visit.userId,
        userName: visit.userName,
        isEU: visit.isEU,
        country: visit.country,
        region: visit.region,
        regionCode: visit.regionCode,
        city: visit.city,
        continent: visit.continent,
        postalCode: visit.postalCode,
        metroCode: visit.metroCode,
        timezone: visit.timezone,
        organization: visit.organization,
        uaRaw: visit.uaRaw,
        browser: visit.browser,
        browserVersion: visit.browserVersion,
        os: visit.os,
        osVersion: visit.osVersion,
        deviceType: visit.deviceType,
        language: visit.language,
        screenWidth: visit.screenWidth,
        screenHeight: visit.screenHeight,
        status: "complete",
        hiddenAt: null,
        endedAt: closedLeaveAt,
        finalizedAt: closedLeaveAt,
        durationMs: closedDurationMs,
        durationSource: closedDurationSource,
        exitReason: closedExitReason,
        leaveAt: closedLeaveAt,
        performanceVisitId: record.performanceVisitId,
        performance: record.performance,
        latitude: visit.latitude,
        longitude: visit.longitude,
      });
    }
  }

  private async handleVisibility(
    record: NormalizedVisibility,
    logger: InvocationLogger,
  ): Promise<void> {
    const updatedAt = toUnixSeconds(record.receivedAt);
    const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
    if (record.visibilityState === "hidden") {
      let rowsWritten = this.sqlRun(
        `
          UPDATE buffered_visits
          SET status = 'hidden_pending',
              hidden_at = ?,
              visibility_at = ?,
              last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
              dirty = 1,
              buffer_revision = buffer_revision + 1,
              flush_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              next_due_at = MIN(
                CASE
                  WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                  ELSE flush_due_at
                END,
                ?
              ),
              updated_at = ?
          WHERE site_id = ?
            AND visit_id = ?
            AND status = 'open'
            AND (visibility_at IS NULL OR visibility_at <= ?)
        `,
        record.eventAt,
        record.eventAt,
        record.eventAt,
        record.eventAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        record.eventAt + HIDDEN_LEAVE_GRACE_MS,
        updatedAt,
        record.siteId,
        record.visitId,
        record.eventAt,
      );
      if (rowsWritten === 0) {
        rowsWritten = this.sqlRun(
          `
            UPDATE buffered_visits
            SET hidden_at = COALESCE(hidden_at, ?),
                visibility_at = ?,
                last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
                dirty = 1,
                buffer_revision = buffer_revision + 1,
                flush_due_at = CASE
                  WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                  ELSE flush_due_at
                END,
                next_due_at = MIN(
                  CASE
                    WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                    ELSE flush_due_at
                  END,
                  COALESCE(hidden_at, ?) + ?
                ),
                updated_at = ?
            WHERE site_id = ?
              AND visit_id = ?
              AND status = 'hidden_pending'
              AND (visibility_at IS NULL OR visibility_at <= ?)
              AND (
                last_activity_at < ?
                OR (hidden_at IS NULL AND last_activity_at = ?)
              )
          `,
          record.eventAt,
          record.eventAt,
          record.eventAt,
          record.eventAt,
          flushDueAt,
          flushDueAt,
          flushDueAt,
          flushDueAt,
          record.eventAt,
          HIDDEN_LEAVE_GRACE_MS,
          updatedAt,
          record.siteId,
          record.visitId,
          record.eventAt,
          record.eventAt,
          record.eventAt,
        );
      }
      logger.info(
        rowsWritten > 0
          ? "do.ingest.visibility_hidden_buffered"
          : "do.ingest.visibility_hidden_ignored",
      );
      if (rowsWritten > 0) {
        await this.pushVisibilityRealtimeRecord(record);
      }
      return;
    }

    const rowsWritten = this.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'open',
            hidden_at = NULL,
            visibility_at = ?,
            last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
            dirty = 1,
            buffer_revision = buffer_revision + 1,
            flush_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = MIN(
              CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              ?
            ),
            updated_at = ?
        WHERE site_id = ?
          AND visit_id = ?
          AND status = 'hidden_pending'
          AND (visibility_at IS NULL OR visibility_at <= ?)
          AND (hidden_at IS NULL OR (? >= hidden_at AND ? - hidden_at <= ?))
      `,
      record.eventAt,
      record.eventAt,
      record.eventAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      record.eventAt + VISIT_TIMEOUT_MS,
      updatedAt,
      record.siteId,
      record.visitId,
      record.eventAt,
      record.eventAt,
      record.eventAt,
      HIDDEN_LEAVE_GRACE_MS,
    );
    logger.info(
      rowsWritten > 0
        ? "do.ingest.visibility_visible_restored"
        : "do.ingest.visibility_visible_ignored",
    );
    if (rowsWritten > 0) {
      await this.pushVisibilityRealtimeRecord(record);
    }
  }

  private async pushVisibilityRealtimeRecord(
    record: NormalizedVisibility,
  ): Promise<void> {
    const visit = await this.getVisitContext(record.siteId, record.visitId);
    if (!visit) return;

    await this.pushRealtimeRecord({
      id: `visibility:${record.visitId}:${record.eventAt}:${record.visibilityState}`,
      eventType: "visibility",
      eventKind: "visibility",
      eventAt: record.eventAt,
      siteId: record.siteId,
      traceId: record.traceId,
      receivedAt: record.receivedAt,
      visitId: visit.visitId,
      sessionId: visit.sessionId,
      startedAt: visit.startedAt,
      pathname: visit.pathname,
      queryString: visit.queryString,
      hash: visit.hashFragment,
      title: visit.title,
      hostname: visit.hostname,
      referrerUrl: visit.referrerUrl,
      referrerHost: visit.referrerHost,
      utmSource: visit.utmSource,
      utmMedium: visit.utmMedium,
      utmCampaign: visit.utmCampaign,
      utmTerm: visit.utmTerm,
      utmContent: visit.utmContent,
      visitorId: visit.visitorId,
      userId: visit.userId,
      userName: visit.userName,
      isEU: visit.isEU,
      country: visit.country,
      region: visit.region,
      regionCode: visit.regionCode,
      city: visit.city,
      continent: visit.continent,
      postalCode: visit.postalCode,
      metroCode: visit.metroCode,
      timezone: visit.timezone,
      organization: visit.asOrganization,
      uaRaw: visit.uaRaw,
      browser: visit.browser,
      browserVersion: visit.browserVersion,
      os: visit.os,
      osVersion: visit.osVersion,
      deviceType: visit.deviceType,
      screenWidth: visit.screenWidth,
      screenHeight: visit.screenHeight,
      language: visit.language,
      status: record.visibilityState === "hidden" ? "hidden_pending" : "open",
      hiddenAt: record.visibilityState === "hidden" ? record.eventAt : null,
      visibilityState: record.visibilityState,
      latitude: visit.latitude,
      longitude: visit.longitude,
    });
  }

  private async attachPerformanceToVisit(
    siteId: string,
    visitId: string,
    performance: TrackerPerformancePayload,
    receivedAt: number,
  ): Promise<void> {
    return attachPerformanceToVisitInBufferStore(
      this.bufferStoreContext(),
      siteId,
      visitId,
      performance,
      receivedAt,
    );
  }

  private async handleCustomEvent(
    record: NormalizedCustomEvent,
    logger: InvocationLogger,
  ): Promise<void> {
    const inserted = await this.insertCustomEvent(record);
    if (!inserted) {
      logger.info("do.ingest.custom_event_duplicate");
      return;
    }
    logger.info("do.ingest.custom_event_buffered");
    writeEventAnalyticsPoint(this.doEnv, record, logger);
    await this.updateOpenVisitActivity(record.visitId, record.eventAt);
    await this.pushRealtimeRecord({
      id: record.eventId,
      eventType: record.eventName,
      eventKind: "custom_event",
      eventAt: record.eventAt,
      siteId: record.siteId,
      traceId: record.traceId,
      receivedAt: record.receivedAt,
      sequence: record.sequence,
      eventId: record.eventId,
      eventName: record.eventName,
      eventDataJson: record.eventDataJson,
      visitId: record.visitId,
      sessionId: record.sessionId,
      startedAt: record.startedAt,
      pathname: record.pathname,
      queryString: record.queryString,
      hash: record.hashFragment,
      title: record.title,
      hostname: record.hostname,
      referrerUrl: record.referrerUrl,
      referrerHost: record.referrerHost,
      utmSource: record.utmSource,
      utmMedium: record.utmMedium,
      utmCampaign: record.utmCampaign,
      utmTerm: record.utmTerm,
      utmContent: record.utmContent,
      visitorId: record.visitorId,
      userId: record.userId,
      userName: record.userName,
      isEU: record.isEU,
      country: record.country,
      region: record.region,
      regionCode: record.regionCode,
      city: record.city,
      continent: record.continent,
      postalCode: record.postalCode,
      metroCode: record.metroCode,
      timezone: record.timezone,
      organization: record.asOrganization,
      uaRaw: record.uaRaw,
      browser: record.browser,
      browserVersion: record.browserVersion,
      os: record.os,
      osVersion: record.osVersion,
      deviceType: record.deviceType,
      screenWidth: record.screenWidth,
      screenHeight: record.screenHeight,
      language: record.language,
      status: "open",
      visibilityState: "visible",
      latitude: record.latitude,
      longitude: record.longitude,
    });
  }

  private async handleIdentify(
    record: NormalizedIdentify,
    logger: InvocationLogger,
  ): Promise<void> {
    const now = Date.now();
    const updatedAt = toUnixSeconds(now);
    const flushDueAt = now + D1_FLUSH_INTERVAL_MS;
    const localVisit = this.sql.sqlOne<{
      sessionId: string | null;
      visitorId: string | null;
    }>(
      `
        SELECT
          session_id AS sessionId,
          visitor_id AS visitorId
        FROM buffered_visits
        WHERE visit_id = ? AND site_id = ?
        LIMIT 1
      `,
      record.visitId,
      record.siteId,
    );
    let serverSessionId = localVisit?.sessionId || "";
    let serverVisitorId = localVisit?.visitorId || "";

    const rowsUpdated = this.sqlRun(
      `
        UPDATE buffered_visits
        SET user_id = ?, user_name = ?, dirty = 1,
            buffer_revision = buffer_revision + 1,
            flush_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN status = 'open' THEN MIN(
                CASE
                  WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                  ELSE flush_due_at
                END,
                last_activity_at + ?
              )
              WHEN status = 'hidden_pending' THEN MIN(
                CASE
                  WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                  ELSE flush_due_at
                END,
                COALESCE(hidden_at, last_activity_at) + ?
              )
              ELSE CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END
            END,
            updated_at = ?
        WHERE visit_id = ?
          AND site_id = ?
          AND (user_id IS NOT ? OR user_name IS NOT ?)
      `,
      record.userId,
      record.userName || null,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      VISIT_TIMEOUT_MS,
      flushDueAt,
      flushDueAt,
      HIDDEN_LEAVE_GRACE_MS,
      flushDueAt,
      flushDueAt,
      updatedAt,
      record.visitId,
      record.siteId,
      record.userId,
      record.userName || null,
    );

    if (rowsUpdated === 0 && !localVisit) {
      const instrumentedEnv = instrumentEnv(this.doEnv, logger);
      const persistedVisit = await createDatabaseRuntime(instrumentedEnv.DB)
        .first<{
          sessionId: string;
          visitorId: string;
        }>({
          sql: `
          SELECT
            session_id AS sessionId,
            visitor_id AS visitorId
          FROM visits
          WHERE visit_id = ? AND site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
          LIMIT 1
        `,
          bindings: [record.visitId, record.siteId],
          tag: "ingest.visits.find_persisted_identify",
        })
        .catch(() => null);
      serverSessionId = persistedVisit?.sessionId || "";
      serverVisitorId = persistedVisit?.visitorId || "";
      await createDatabaseRuntime(instrumentedEnv.DB)
        .run({
          sql: `
          UPDATE visits
          SET user_id = ?, user_name = ?
          WHERE visit_id = ? AND site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
        `,
          bindings: [
            record.userId,
            record.userName || null,
            record.visitId,
            record.siteId,
          ],
          tag: "ingest.visits.update_identify",
        })
        .catch(() => {});
    }
    logger.info(
      localVisit
        ? "do.ingest.identify_buffered"
        : "do.ingest.identify_persisted",
    );
    await this.pushRealtimeRecord({
      id: `identify:${record.visitId}:${record.receivedAt}`,
      eventType: "identify",
      eventKind: "identify",
      eventAt: record.receivedAt,
      siteId: record.siteId,
      traceId: record.traceId,
      receivedAt: record.receivedAt,
      visitId: record.visitId,
      sessionId: serverSessionId,
      pathname: "",
      hash: "",
      title: "",
      hostname: "",
      referrerUrl: "",
      referrerHost: "",
      visitorId: serverVisitorId,
      userId: record.userId,
      userName: record.userName,
      country: "",
      region: "",
      regionCode: "",
      city: "",
      continent: "",
      timezone: "",
      organization: "",
      browser: "",
      os: "",
      osVersion: "",
      deviceType: "",
      language: "",
      latitude: null,
      longitude: null,
    });
  }

  private async getVisitContext(
    siteId: string,
    visitId: string,
  ): Promise<StoredOpenVisit | null> {
    return getVisitContextFromBufferStore(
      this.bufferStoreContext(),
      siteId,
      visitId,
    );
  }

  private async findRecentVisitorSession(input: {
    siteId: string;
    visitorId: string;
    visitId: string;
    startedAt: number;
    sessionWindowMs: number;
    routePreviousHostname?: string;
    routePreviousPathname?: string;
    routePreviousQueryString?: string;
    routePreviousHashFragment?: string;
  }): Promise<RecentVisitorSession | null> {
    return findRecentVisitorSessionInBufferStore(
      this.bufferStoreContext(),
      input,
    );
  }

  private async readPersistedVisitRow(
    siteId: string,
    visitId: string,
  ): Promise<BufferedVisitRow | null> {
    return readPersistedVisitRowFromBufferStore(
      this.bufferStoreContext(),
      siteId,
      visitId,
    );
  }

  private insertBufferedVisitRow(row: BufferedVisitRow): void {
    insertBufferedVisitRowInBufferStore(this.bufferStoreContext(), row);
  }

  private async insertVisit(record: NormalizedPageview): Promise<boolean> {
    return insertVisitInBufferStore(this.bufferStoreContext(), record);
  }

  private async insertCustomEvent(
    record: NormalizedCustomEvent,
  ): Promise<boolean> {
    return insertCustomEventInBufferStore(this.bufferStoreContext(), record);
  }

  private insertBufferedCustomEvent(record: BufferedCustomEventInput): boolean {
    return insertBufferedCustomEventInBufferStore(
      this.bufferStoreContext(),
      record,
    );
  }

  private async updateOpenVisitActivity(
    visitId: string,
    eventAt: number,
  ): Promise<void> {
    return updateOpenVisitActivityInBufferStore(
      this.bufferStoreContext(),
      visitId,
      eventAt,
    );
  }

  private pushDurationFinalization(
    visitId: string,
    startedAt: number,
    durationMs: number | null,
  ): void {
    // A timeout contributes zero. It needs no analytics broadcast.
    if (durationMs === null || durationMs === 0) return;
    pushDurationFinalizationToSockets(
      getDurableObjectWebSockets(this.doState),
      [visitId, startedAt, durationMs],
    );
  }

  private async pushRealtimeRecord(
    record: RealtimeSnapshotRecord,
  ): Promise<void> {
    await pushRealtimeRecordToSockets(
      getDurableObjectWebSockets(this.doState),
      record,
    );
  }

  private async reconcileAlarm(
    logger: InvocationLogger,
    afterMaintenance = false,
    alarmInfo?: { retryCount?: number; isRetry?: boolean },
    retryOnFailure = false,
  ): Promise<void> {
    const now = Date.now();
    const cleanupDueAt =
      this.visitCleanupDueAt === undefined
        ? (this.visitCleanupDueAt = readVisitCleanupDueAt(this.sql))
        : this.visitCleanupDueAt;
    const nextDue = getEarliestDueWork(
      {
        sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.sqlOne<T>(query, ...bindings),
      },
      cleanupDueAt,
    );
    const current = await this.getAlarm(logger);

    if (nextDue.nextDueAt === null) {
      if (current !== null) {
        await this.deleteAlarm(logger);
        logger.info("do.alarm.reconciled", {
          action: "deleted",
          previousAlarmAt: current,
          targetAlarmAt: null,
          nextDueAt: null,
          nextDueKind: null,
          nextDueEntity: null,
          afterMaintenance,
          isOverdueRetry: false,
          retryCount: alarmInfo?.retryCount ?? 0,
          isRetry: Boolean(alarmInfo?.isRetry),
        });
      }
      return;
    }

    const isOverdue = nextDue.nextDueAt <= now;
    const retryAt = now + D1_FLUSH_INTERVAL_MS;
    // A previously scheduled Alarm can remain in storage after its delivery
    // was stranded. Reconcile requests are the recovery path for those DOs,
    // so move a sufficiently old due Alarm back to "now". Keep a short grace
    // period after repairing it to avoid turning every ingest request into
    // another Alarm write while the platform is dispatching the Alarm.
    const isOverdueAlarmRepair =
      current !== null && current <= now - D1_FLUSH_INTERVAL_MS;
    const target = retryOnFailure
      ? isOverdue
        ? retryAt
        : Math.min(nextDue.nextDueAt, retryAt)
      : isOverdue && afterMaintenance
        ? retryAt
        : isOverdue
          ? now
          : nextDue.nextDueAt;
    const isOverdueRetry = isOverdue && afterMaintenance;

    if (current === null) {
      await this.setAlarm(logger, target);
      logger.info("do.alarm.reconciled", {
        action: "set",
        previousAlarmAt: null,
        targetAlarmAt: target,
        nextDueAt: nextDue.nextDueAt,
        nextDueKind: nextDue.reason,
        nextDueEntity: nextDue.entity,
        afterMaintenance,
        isOverdueRetry,
        retryOnFailure,
        retryCount: alarmInfo?.retryCount ?? 0,
        isRetry: Boolean(alarmInfo?.isRetry),
      });
      return;
    }

    if (
      current > target ||
      (retryOnFailure && current <= now) ||
      isOverdueAlarmRepair
    ) {
      await this.setAlarm(logger, target);
      logger.info("do.alarm.reconciled", {
        action: "set",
        previousAlarmAt: current,
        targetAlarmAt: target,
        nextDueAt: nextDue.nextDueAt,
        nextDueKind: nextDue.reason,
        nextDueEntity: nextDue.entity,
        afterMaintenance,
        isOverdueRetry,
        retryOnFailure,
        isOverdueAlarmRepair,
        retryCount: alarmInfo?.retryCount ?? 0,
        isRetry: Boolean(alarmInfo?.isRetry),
      });
      return;
    }

    logger.info("do.alarm.reconciled", {
      action: "kept",
      previousAlarmAt: current,
      targetAlarmAt: target,
      nextDueAt: nextDue.nextDueAt,
      nextDueKind: nextDue.reason,
      nextDueEntity: nextDue.entity,
      afterMaintenance,
      isOverdueRetry,
      retryOnFailure,
      isOverdueAlarmRepair,
      retryCount: alarmInfo?.retryCount ?? 0,
      isRetry: Boolean(alarmInfo?.isRetry),
    });
  }

  private async pushInitialSnapshotToSocket(
    socket: WebSocket,
    logger: InvocationLogger,
    protocol: RealtimeSnapshotProtocol,
  ): Promise<boolean> {
    if (this.logdo) return this.logdo.initialSnapshot(socket, protocol);
    return pushInitialRealtimeSnapshot(
      {
        sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlAll<T>(logger, query, ...bindings),
      },
      socket,
      protocol,
    );
  }

  private flushStoreContext(logger: InvocationLogger) {
    const env = instrumentEnv(this.doEnv, logger);
    return {
      env,
      dictionaryIds: this.dictionaryIds,
      sitePks: this.sitePks,
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlAll<T>(logger, query, ...bindings),
      sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlOne<T>(logger, query, ...bindings),
      sqlRun: (query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlRun(logger, query, ...bindings),
      getVisitCleanupDueAt: () => this.visitCleanupDueAt,
      setVisitCleanupDueAt: (dueAt: number | null) => {
        this.visitCleanupDueAt = dueAt;
      },
      readPersistedVisitRow: this.readPersistedVisitRow.bind(this),
      insertBufferedVisitRow: this.insertBufferedVisitRow.bind(this),
      hasOpenVisitsForVisitor: (siteId: string, visitorId: string) =>
        hasOpenVisitsForVisitor(this.sql, siteId, visitorId),
      pushRealtimeRecord: this.pushRealtimeRecord.bind(this),
      pushDurationFinalization: this.pushDurationFinalization.bind(this),
      writeTrafficVisitFinalizedFact: (
        input: Parameters<typeof writeTrafficVisitFinalizedFact>[1],
      ) => writeTrafficVisitFinalizedFact(this.doEnv, input, logger),
      writeTrafficSessionEndedFact: (
        input: Parameters<typeof writeTrafficSessionEndedFact>[1],
      ) => writeTrafficSessionEndedFact(this.doEnv, input, logger),
      observability: logger,
    };
  }

  private async flushPendingToD1(
    logger: InvocationLogger,
    force = false,
  ): Promise<void> {
    return flushPendingToD1InFlushStore(this.flushStoreContext(logger), force);
  }

  private async cleanupBufferedRows(logger: InvocationLogger): Promise<void> {
    return cleanupBufferedRowsInFlushStore(this.flushStoreContext(logger));
  }

  private async flushTimeouts(logger: InvocationLogger): Promise<void> {
    return flushTimeoutsInFlushStore(this.flushStoreContext(logger));
  }

  private async runMaintenance(
    logger: InvocationLogger,
    forceFlush = false,
  ): Promise<void> {
    this.activeNowCache = null;
    await logger.measure("do.flush_timeouts", () => this.flushTimeouts(logger));
    await logger.measure("do.flush_pending", () =>
      this.flushPendingToD1(logger, forceFlush),
    );
    await logger.measure("do.cleanup", () => this.cleanupBufferedRows(logger));
  }
}

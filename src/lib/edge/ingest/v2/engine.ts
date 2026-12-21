import type { DatabaseRuntime } from "@/lib/db";
import { ACTIVE_NOW_WINDOW_MS } from "@/lib/edge/ingest/constants";
import { jsonResponse } from "@/lib/edge/ingest/normalize";
import {
  isOrdinaryReplayProof,
  ORDINARY_REPLAY_NEGATIVE_MAX_AGE_MS,
  type OrdinaryReplayAdmission,
} from "@/lib/edge/ingest/processing/replay-proof";
import {
  pushInitialRealtimeSnapshotFromSource,
  snapshotQueryParams,
} from "@/lib/edge/ingest/realtime";
import type { RealtimeWidgetAggregate } from "@/lib/edge/ingest/realtime-widget";
import { normalizeIngestRecord } from "@/lib/edge/ingest/record-normalize";
import type { BufferedCustomEventInput } from "@/lib/edge/ingest/types";
import { hasAuthorizedRealtimeViewer } from "@/lib/edge/ingest/websocket-support";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env, IngestEnvelopePayload } from "@/lib/edge/types";
import {
  clampString,
  coerceString,
  resolveSessionWindowMinutes,
} from "@/lib/edge/utils";
import {
  canonicalEventPayload,
  isEventEnvelopeV1,
  SERVER_EVENT_LIMITS,
} from "@/lib/events/protocol";
import { isReservedEventName, resolveEventName } from "@/lib/events/registry";
import type { RealtimeSnapshotProtocol } from "@/lib/realtime/snapshot-codec";

import { handleLogDoDiagnostic, readLogDoDiagnostic } from "./diagnostic";
import { LogDoEffects } from "./effects";
import { type CoreInput, LogDoStorageEngine } from "./engine-storage";
import { LogDoMaintenance } from "./maintenance";
import { canApplyVisibility, canBufferSubmitLifecycle } from "./reducer";
import type { AlarmStorage } from "./scheduler";
import { peekLiveWalMeta, type WalStorage } from "./wal";

export interface LogDoHost {
  siteId: string;
  storage: WalStorage & AlarmStorage;
  env: Env;
  now: () => number;
  jitterMs: () => number;
  resumeImmediately?: boolean;
  durable: () => Promise<void>;
  abort: (error: unknown) => void;
  resolveDatabase: () => Promise<{ db: DatabaseRuntime; sitePk: number }>;
  sockets: () => Iterable<WebSocket>;
  report: (kind: "d1" | "effect" | "fatal", error: unknown) => void;
}

/**
 * Host adapter for an ALREADY activated V2 namespace. The migration owner
 * must establish the durable site/engine marker before constructing this.
 * Never initialize an empty WAL or silently fall back to V1 here.
 */
/** Browser track() as a canonical, Visit-linked M3 WAL record. */
function browserEvent(
  t: number,
  event: {
    siteId: string;
    visitId: string;
    eventId: string;
    eventName: string;
    eventDataJson: string;
    traceId?: string;
    ordinaryReplayProof?: string;
    occurredAt: number;
    receivedAt: number;
  },
): CoreInput | null {
  const payload = canonicalEventPayload(event.eventDataJson);
  // "#"/"@" names are reserved: a browser may only send registered
  // observations allowed for the browser source, never "@" business facts.
  const resolution = resolveEventName(event.eventName, "browser");
  if (!resolution.ok) return null;
  if (
    resolution.definition &&
    !resolution.definition.validate(
      JSON.parse(payload.json) as Record<string, unknown>,
      (owner, key) => {
        const value = (owner as Record<string, unknown>)[key];
        return typeof value === "number" ? String(value) : undefined;
      },
    )
  )
    return null;
  return {
    k: "ev",
    t,
    r: {
      v: 4,
      ...(event.traceId ? { traceId: event.traceId } : {}),
      siteId: event.siteId,
      eventId: event.eventId,
      eventName: resolution.definition?.name ?? event.eventName,
      ...(event.ordinaryReplayProof
        ? { ordinaryReplayProof: event.ordinaryReplayProof }
        : {}),
      eventDataJson: payload.json,
      nodeCount: payload.nodeCount,
      payloadBytes: payload.payloadBytes,
      occurredAt: event.occurredAt,
      receivedAt: event.receivedAt,
      // The collector never assigned a browser sequence (always 0).
      sequence: null,
      source: "browser",
      systemId: resolution.systemId,
      visitId: event.visitId,
      sessionId: null,
      visitorId: null,
      userId: null,
    },
  };
}

function isReplayAdmission(value: unknown): value is OrdinaryReplayAdmission {
  if (!value || typeof value !== "object") return false;
  const { checkedAt, proof } = value as Partial<OrdinaryReplayAdmission>;
  return (
    isOrdinaryReplayProof(proof) &&
    typeof checkedAt === "number" &&
    Number.isSafeInteger(checkedAt) &&
    checkedAt > 0
  );
}

function isFreshReplayAdmission(
  admission: OrdinaryReplayAdmission,
  receivedAt: number,
  now: number,
): boolean {
  const fresh = (at: number) =>
    Number.isSafeInteger(at) &&
    now >= at &&
    now - at <= ORDINARY_REPLAY_NEGATIVE_MAX_AGE_MS;
  return fresh(admission.checkedAt) && fresh(receivedAt);
}

export class LogDoEngine {
  readonly storageEngine: LogDoStorageEngine;
  readonly maintenance: LogDoMaintenance;
  private widgetCache: {
    expiresAt: number;
    value: RealtimeWidgetAggregate;
  } | null = null;
  private activeCache: {
    seq: number;
    bucket: number;
    expiresAt: number;
    value: number;
  } | null = null;
  private ingress: Promise<void> = Promise.resolve();
  private readonly activeWork = new Set<Promise<unknown>>();
  private forceBarrier: Promise<void> | null = null;
  constructor(private readonly host: LogDoHost) {
    this.storageEngine = new LogDoStorageEngine(host.storage, host.abort);
    const effects = new LogDoEffects(this.storageEngine.realtime, {
      env: host.env,
      sockets: host.sockets,
      report: (error) => host.report("effect", error),
      get logger() {
        return currentInvocationLogger();
      },
    });
    this.maintenance = new LogDoMaintenance({
      storage: host.storage,
      engine: this.storageEngine,
      now: host.now,
      jitterMs: host.jitterMs,
      resumeImmediately: host.resumeImmediately,
      hasRealtimeViewer: () =>
        hasAuthorizedRealtimeViewer(host.sockets(), host.now()),
      resolveDatabase: host.resolveDatabase,
      durable: host.durable,
      prepareEffects: (line, descriptions) =>
        effects.prepare(line, descriptions),
      prepareDependencyEffects: (events) => effects.prepareDependencies(events),
      committedStandaloneAnalytics: (events) =>
        effects.prepareCommittedStandalone(events)(),
      report: (kind, error) => {
        host.report(kind, error);
        if (kind === "fatal") host.abort(error);
      },
      // Snapshot reads are synchronous. Effects hold frozen payloads, not
      // WAL references. The single maintenance owner never collects while
      // a D1 plan/dependency operation is in flight. All retained context
      // and recovery pins are already derived by ReferenceGraph.
      gcReferences: () => ({
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
      }),
    });
  }

  private async admitted<T>(work: () => Promise<T>): Promise<T> {
    if (this.forceBarrier) {
      await this.forceBarrier;
      return this.admitted(work);
    }
    const operation = Promise.resolve().then(work);
    this.activeWork.add(operation);
    try {
      return await operation;
    } finally {
      this.activeWork.delete(operation);
    }
  }

  ingest(request: Request): Promise<Response> {
    return this.admitted(() => this.ingestRequest(request));
  }

  /** Authorized server events or browser standalone facts from the Worker. */
  ingestEvents(request: Request): Promise<Response> {
    return this.admitted(() => this.ingestEventsRequest(request));
  }

  private async ingestEventsRequest(request: Request): Promise<Response> {
    const logger = currentInvocationLogger();
    let body: { siteId?: unknown; events?: unknown; ordinaryReplay?: unknown };
    try {
      body = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (
      body?.siteId !== this.host.siteId ||
      !Array.isArray(body.events) ||
      body.events.length < 1 ||
      body.events.length > SERVER_EVENT_LIMITS.maxBatchEvents ||
      !body.events.every(isEventEnvelopeV1)
    )
      return new Response("Bad Request", { status: 400 });
    const envelopes = body.events;
    const admission = body.ordinaryReplay;
    // The internal /submit adapter sends exactly one already prepared
    // standalone fact per admission. The trusted server batch is unchanged.
    if (
      admission !== undefined &&
      (!isReplayAdmission(admission) ||
        envelopes.length !== 1 ||
        envelopes[0]?.source !== "browser" ||
        envelopes[0].systemId !== null ||
        envelopes[0].visitId !== null)
    )
      return new Response("Bad Request", { status: 400 });
    const operation = this.ingress.then(() => {
      const engine = this.storageEngine;
      const completions: Promise<unknown>[] = [];
      let duplicate = false;
      const results = envelopes.flatMap((envelope) => {
        const prior = engine.state.events.get(envelope.eventId);
        if (prior) {
          duplicate = true;
          if (admission && prior.ordinaryReplayProof !== admission.proof) {
            logger?.warn(
              prior.ordinaryReplayProof
                ? "do.ingest.ordinary_replay_conflict"
                : "do.ingest.ordinary_replay_unverifiable",
            );
            return [];
          }
          return [{ eventId: envelope.eventId, durable: "wal" as const }];
        }
        const receivedNow = this.host.now();
        if (
          admission &&
          !isFreshReplayAdmission(admission, envelope.receivedAt, receivedNow)
        ) {
          logger?.warn("do.ingest.ordinary_replay_admission_expired");
          return [];
        }
        // The synchronous prefix of maintenance.ingest appends before yielding.
        completions.push(
          this.maintenance.ingest({
            k: "ev",
            t: receivedNow,
            r: {
              v: 4,
              ...(envelope.traceId ? { traceId: envelope.traceId } : {}),
              ...(admission ? { ordinaryReplayProof: admission.proof } : {}),
              // Both callers are internal. Only /submit builds browser
              // standalone envelopes; the trusted API uses source=server.
              ...(admission ||
              (envelope.source === "browser" &&
                envelope.systemId === null &&
                envelope.visitId === null &&
                envelope.sessionId === null &&
                envelope.visitorId === null &&
                envelope.userId === null)
                ? { deferStandaloneAnalytics: true as const }
                : {}),
              siteId: this.host.siteId,
              eventId: envelope.eventId,
              eventName: envelope.name,
              eventDataJson: envelope.properties,
              nodeCount: envelope.nodeCount,
              payloadBytes: envelope.payloadBytes,
              occurredAt: envelope.occurredAt,
              receivedAt: envelope.receivedAt,
              sequence: envelope.sequence,
              source: envelope.source,
              systemId: envelope.systemId,
              visitId: envelope.visitId,
              sessionId: envelope.sessionId,
              visitorId: envelope.visitorId,
              userId: envelope.userId,
            },
          }),
        );
        return [{ eventId: envelope.eventId, durable: "wal" as const }];
      });
      // A retried event may still be confirming its original append.
      if (duplicate) completions.push(this.reconcile());
      return { results, completion: Promise.all(completions) };
    });
    this.ingress = operation.then(
      () => {},
      () => {},
    );
    const { results, completion } = await operation;
    await completion;
    logger?.info("do.ingest.events_accepted", { events: results.length });
    return jsonResponse({ ok: true, results }, 202);
  }

  private async ingestRequest(request: Request): Promise<Response> {
    const logger = currentInvocationLogger();
    const badRequest = () => {
      logger?.warn("do.ingest.bad_request");
      return new Response("Bad Request", { status: 400 });
    };
    let envelope: IngestEnvelopePayload;
    try {
      const read = () => request.json<IngestEnvelopePayload>();
      envelope = await (logger
        ? logger.measure("do.request_body_read", read)
        : read());
    } catch {
      return badRequest();
    }
    if (!envelope || typeof envelope !== "object" || !envelope.request)
      return badRequest();
    logger?.setTraceId(envelope.trace?.id || undefined);
    logger?.info("do.ingest.received");
    const siteId = clampString(coerceString(envelope.client?.siteId), 120);
    if (siteId && siteId !== this.host.siteId) return badRequest();
    const proof = envelope.ordinaryReplay;
    if (
      proof &&
      (envelope.trace?.source !== "submit" ||
        envelope.client.kind !== "custom_event" ||
        !envelope.client.visitId ||
        !envelope.client.eventName ||
        isReservedEventName(envelope.client.eventName) ||
        !isReplayAdmission(proof))
    )
      return badRequest();

    // Normalization performs asynchronous identity derivation. Serialize
    // normalization and the synchronous append boundary, not network
    // durability or effect delivery, to avoid stale session candidates.
    const operation = this.ingress.then(async () => {
      let waiting: BufferedCustomEventInput | undefined;
      let reserved = false;
      const engine = this.storageEngine;
      const normalize = () =>
        normalizeIngestRecord(envelope, {
          env: this.host.env,
          getVisitContext: async (site, id) => {
            if (site !== this.host.siteId) return null;
            const context = engine.realtime.visitContext(id);
            return context
              ? {
                  ...context.pageview,
                  userId: context.visit.userId,
                  userName: context.visit.userName,
                  lastActivityAt: context.visit.lastActivityAt,
                }
              : null;
          },
          findRecentVisitorSession: async (query) => {
            const match = engine.indexes.findVisitor(query);
            return match
              ? { ...match.candidate, routeMatch: match.routeMatch }
              : null;
          },
          insertBufferedCustomEvent: (record) => {
            waiting = record;
            return !engine.state.events.has(record.eventId);
          },
        });
      const result = await (logger
        ? logger.measure("do.ingest.normalize", normalize)
        : normalize());
      const record = result.record;
      if (!record)
        logger?.warn("do.ingest.ignored." + (result.reason || "unknown"));
      let input: CoreInput | null | undefined;
      const t = this.host.now();
      const fromSubmit = envelope.trace?.source === "submit";
      if (record) {
        switch (record.kind) {
          case "pageview":
            input = {
              k: "pv",
              t,
              r: record,
              w: resolveSessionWindowMinutes(this.host.env) * 60_000,
              ...(fromSubmit ? { submitParent: true } : {}),
            };
            break;
          case "visibility":
            input = { k: "vis", t, r: record };
            break;
          case "leave":
            input = { k: "leave", t, r: record };
            break;
          case "identify":
            input = { k: "id", t, r: record };
            break;
          case "custom_event":
            input = browserEvent(t, {
              siteId: record.siteId,
              visitId: record.visitId,
              eventId: record.eventId,
              eventName: record.eventName,
              ordinaryReplayProof: proof?.proof,
              eventDataJson: record.eventDataJson,
              traceId: record.traceId,
              occurredAt: record.eventAt,
              receivedAt: record.receivedAt,
            });
            break;
        }
      } else if (waiting && result.detail?.buffered === true) {
        // M3 facts never wait for a Visit; a not-yet-local Visit only
        // means the event has no realtime context.
        input = browserEvent(t, {
          ...waiting,
          ordinaryReplayProof: proof?.proof,
          traceId: envelope.trace?.id,
        });
      }
      if (input === null) {
        logger?.warn("do.ingest.ignored.reserved_event_name");
        input = undefined;
        reserved = true;
      }
      const response = () =>
        new Response(
          reserved
            ? "ignored:reserved_event_name"
            : // A Visit-less custom event (new or a durable duplicate) is a
              // normal M3 acceptance, never "waiting".
              record || waiting
              ? "ok"
              : `ignored:${result.reason || "unknown"}`,
          { status: 202 },
        );
      if (!input) {
        // The normalization callback may have found an already buffered
        // waiting event while the original request is confirming storage.
        // Do not acknowledge it before the durable boundary.
        if (waiting && !reserved)
          currentInvocationLogger()?.increment("logdoDuplicateSkips");
        return {
          completion:
            waiting && !reserved
              ? this.reconcile().then(response)
              : Promise.resolve(response()),
        };
      }
      if (proof && input.k === "ev") {
        const prior = engine.state.events.get(input.r.eventId);
        if (prior && prior.ordinaryReplayProof !== proof.proof) {
          logger?.warn(
            prior.ordinaryReplayProof
              ? "do.ingest.ordinary_replay_conflict"
              : "do.ingest.ordinary_replay_unverifiable",
          );
          return {
            completion: this.reconcile().then(
              () =>
                new Response(
                  prior.ordinaryReplayProof
                    ? "ignored:replay_conflict"
                    : "ignored:replay_unverifiable",
                  { status: 202 },
                ),
            ),
          };
        }
        // A stale negative from the Worker must never create new effects.
        // Existing matching hot facts are already suppressed regardless.
        if (
          !prior &&
          !isFreshReplayAdmission(
            proof,
            envelope.request.receivedAt,
            this.host.now(),
          )
        )
          return {
            completion: Promise.resolve(
              new Response("ignored:replay_admission_expired", { status: 202 }),
            ),
          };
      }
      // These two duplicate classes have no business/state/effect changes.
      // Check before cold promotion or index mutation. Preserve the V1
      // response contract, including the waiting-event response, and
      // confirm any original in-flight append before acknowledging.
      if (
        (input.k === "pv" &&
          (engine.state.visits.has(input.r.visitId) ||
            engine.state.coldDirectory.has(input.r.visitId))) ||
        (input.k === "ev" && engine.state.events.has(input.r.eventId))
      ) {
        currentInvocationLogger()?.increment("logdoDuplicateSkips");
        return { completion: this.reconcile().then(response) };
      }
      // No-op lifecycle reports have neither a durable business change nor
      // an AE/WS effect. Keep cold active records on the normal path: the
      // compact directory cannot prove their visibility timestamps.
      if (input.k === "vis" || (input.k === "leave" && !input.r.performance)) {
        const visit = engine.state.visits.get(input.r.visitId);
        const cold = engine.state.coldDirectory.get(input.r.visitId);
        const coldActive =
          cold?.candidate.status === "open" ||
          cold?.candidate.status === "hidden_pending";
        const hotActive =
          visit?.status === "open" || visit?.status === "hidden_pending";
        if (
          !coldActive &&
          (input.k === "vis" ? !canApplyVisibility(visit, input.r) : !hotActive)
        ) {
          if (
            !fromSubmit ||
            visit ||
            cold ||
            !canBufferSubmitLifecycle(engine.state, input)
          )
            return { completion: this.reconcile().then(response) };
          input.submitPending = true;
        }
      }
      // The synchronous prefix of maintenance.ingest appends before yielding.
      const completion = this.maintenance.ingest(input).then(() => response());
      return { completion };
    });
    this.ingress = operation.then(
      () => {},
      () => {},
    );
    const { completion } = await operation;
    const response = await completion;
    logger?.info("do.ingest.completed");
    return response;
  }

  snapshot(url: URL): Response {
    const { fromMs, toMs, limit } = snapshotQueryParams(url);
    const view = this.storageEngine.realtime;
    const visits = view.activeVisits(this.host.now() - ACTIVE_NOW_WINDOW_MS);
    const activeNow = new Set(
      visits
        .map((v) => v.visitorId)
        .filter((v) => v !== null && v !== undefined),
    ).size;
    return jsonResponse({
      ok: true,
      buffered: 0,
      activeNow,
      events: view.events(fromMs, toMs, limit),
      visits,
    });
  }

  active(): Response {
    const now = this.host.now(),
      bucket = Math.floor((now - ACTIVE_NOW_WINDOW_MS) / 1000);
    const seq = this.storageEngine.state.seq,
      cached = this.activeCache;
    const activeNow =
      cached &&
      cached.seq === seq &&
      cached.bucket === bucket &&
      now < cached.expiresAt
        ? cached.value
        : this.storageEngine.realtime.activeNow(now);
    if (
      !cached ||
      cached.seq !== seq ||
      cached.bucket !== bucket ||
      now >= cached.expiresAt
    )
      this.activeCache = {
        seq,
        bucket,
        expiresAt: now + 1000,
        value: activeNow,
      };
    return jsonResponse({ ok: true, activeNow });
  }

  widget(): Response {
    const now = this.host.now(),
      cached = this.widgetCache;
    if (cached && now < cached.expiresAt)
      return jsonResponse({ ok: true, ...cached.value });
    const value = this.storageEngine.realtime.widget(now);
    this.widgetCache = { expiresAt: now + 15_000, value };
    return jsonResponse({ ok: true, ...value });
  }

  diagnostic(): Promise<Response> {
    return handleLogDoDiagnostic(
      this.host.storage,
      this.storageEngine,
      this.maintenance,
      this.host.now(),
    );
  }

  initialSnapshot(
    socket: WebSocket,
    protocol: RealtimeSnapshotProtocol,
  ): Promise<boolean> {
    return pushInitialRealtimeSnapshotFromSource(
      this.storageEngine.realtime,
      socket,
      protocol,
    );
  }

  viewerConnected(): Promise<void> {
    return this.admitted(() => this.maintenance.viewerConnected());
  }

  async reconcile(includeDiagnostic = false): Promise<Response> {
    try {
      await this.maintenance.reconcile();
      await this.host.durable();
    } catch (error) {
      this.host.abort(error);
      throw error;
    }
    if (includeDiagnostic) {
      // Do not make diagnostic failure a fatal storage/reconcile failure.
      try {
        const engine = this.storageEngine;
        const state = engine.state;
        const schedule = this.maintenance.diagnostics();
        const now = this.host.now();
        const metrics: Record<string, number> = {
          bufferedVisits: state.visits.size + state.coldDirectory.size,
          dirtyVisits: state.dirtyWatermark.size,
          bufferedCustomEvents: state.events.size,
          flushAttempts: schedule.failures,
          cursorLag: state.seq - state.cursor,
          hotVisits: state.visits.size,
          coldVisits: state.coldDirectory.size,
          hotOverflow: Number(state.visits.size > 20000),
          sessions: state.sessions.size,
          dependencies: state.dependencies.size,
          quarantined: state.quarantined.size,
          backoffMs: Math.max(0, (schedule.retryAt ?? now) - now),
          ...engine.recoveryMetrics,
          ...engine.indexes.diagnostics(),
        };
        // The existing detailed diagnostic walks these collections; cap it
        // strictly. Large DOs still contribute cheap size/health indicators.
        const meta = peekLiveWalMeta(this.host.storage);
        if (meta && meta.seq === state.seq)
          Object.assign(metrics, {
            checkpointBytes: meta.checkpointBytes,
            tailBytes: meta.tailBytes,
            headBytes: meta.headBytes,
          });
        let complete =
          state.visits.size +
            state.coldDirectory.size +
            state.events.size +
            state.sessions.size <=
          256;
        if (complete) {
          try {
            const d = await readLogDoDiagnostic(
              this.host.storage,
              engine,
              this.maintenance,
              now,
              256,
            );
            Object.assign(metrics, {
              openStale: d.visits.open.stale,
              openTimedOut: d.visits.open.timedOut,
              openHardAged: d.visits.open.hardAged,
              openFutureSkewed: d.visits.open.futureSkewed,
              stuckDirtyVisits: d.visits.dirty.stuck,
              dirtyCustomEvents: d.customEvents.dirty,
              stuckDirtyCustomEvents: d.customEvents.stuck,
              checkpointBytes: d.logdo.checkpointBytes,
              tailBytes: d.logdo.tailBytes,
              headBytes: d.logdo.headBytes,
              alarmMissing: Number(
                d.alarm.nextDueAt !== null && d.alarm.scheduledAt === null,
              ),
              alarmOverdueMs:
                d.alarm.scheduledAt === null
                  ? 0
                  : Math.max(0, now - d.alarm.scheduledAt),
            });
          } catch {
            complete = false;
          }
        }
        return jsonResponse({
          ok: true,
          diagnostic: { engine: "v2", complete, metrics },
        });
      } catch {
        /* Reconcile already succeeded; omit the diagnostic. */
      }
    }
    return jsonResponse({ ok: true });
  }

  alarm(): Promise<void> {
    return this.admitted(() => this.maintenance.run());
  }

  async forceFlush(): Promise<Response> {
    if (this.forceBarrier) {
      await this.forceBarrier;
      return this.forceFlush();
    }
    let release!: () => void;
    this.forceBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await Promise.allSettled([...this.activeWork]);
      await this.maintenance.forceFlush();
      return jsonResponse({ ok: true });
    } finally {
      this.forceBarrier = null;
      release();
    }
  }
}

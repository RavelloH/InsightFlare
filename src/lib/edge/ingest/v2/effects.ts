import {
  type TrafficAnalyticsEnvironment,
  type TrafficAnalyticsLogger,
  writeEventAnalyticsPoint,
  writeTrafficPageviewFact,
  writeTrafficSessionEndedFact,
  writeTrafficVisitFinalizedFact,
} from "@/lib/edge/analytics-engine";
import { WS_PRESENCE_LEAVE_EVENT } from "@/lib/edge/ingest/constants";
import type { RealtimeSnapshotRecord } from "@/lib/edge/ingest/normalize";
import { pageviewTrafficSnapshot } from "@/lib/edge/ingest/pageview-snapshot";
import {
  pushDurationFinalizationToSockets,
  pushRealtimeRecordToSockets,
} from "@/lib/edge/ingest/realtime";
import type {
  NormalizedCustomEvent,
  NormalizedVisitContext,
} from "@/lib/edge/types";

import type { ResolvedDependencyEvent } from "./dependency-consumer";
import {
  type CoreLine,
  type EventRecord,
  type EventRecordV4,
  isEventRecordV4,
} from "./lines";
import type { LogDoRealtimeView } from "./realtime-view";
import type { ReducerEffect } from "./reducer";

type Action = () => void | Promise<void>;
export type PreparedEffects = () => Promise<void>;

interface EffectHost {
  env: TrafficAnalyticsEnvironment;
  sockets: () => Iterable<WebSocket>;
  logger?: TrafficAnalyticsLogger;
  report: (error: unknown) => void;
}

const emptyContext = {
  siteId: "",
  visitId: "",
  sessionId: "",
  visitorId: "",
  startedAt: 0,
  pathname: "",
  queryString: "",
  hashFragment: "",
  title: "",
  hostname: "",
  referrerUrl: "",
  referrerHost: "",
  utmSource: "",
  utmMedium: "",
  utmCampaign: "",
  utmTerm: "",
  utmContent: "",
  isEU: false,
  country: "",
  region: "",
  regionCode: "",
  city: "",
  continent: "",
  postalCode: "",
  metroCode: "",
  timezone: "",
  asOrganization: "",
  uaRaw: "",
  browser: "",
  browserVersion: "",
  os: "",
  osVersion: "",
  deviceType: "",
  language: "",
  latitude: null,
  longitude: null,
  screenWidth: null,
  screenHeight: null,
  userId: "",
  userName: "",
} satisfies NormalizedVisitContext;

function wsContext(context: NormalizedVisitContext) {
  return {
    ...context,
    hash: context.hashFragment,
    organization: context.asOrganization,
  };
}

/** The D1 fallback uses the same persisted context as V1, not client fields. */
function parentContext(
  parent: ResolvedDependencyEvent["parent"],
): NormalizedVisitContext {
  const str = (key: string) =>
    typeof parent[key] === "string" ? (parent[key] as string) : "";
  const num = (key: string) =>
    typeof parent[key] === "number" ? (parent[key] as number) : null;
  return {
    siteId: str("site_id"),
    visitId: str("visit_id"),
    sessionId: str("session_id"),
    visitorId: str("visitor_id"),
    startedAt: num("started_at") ?? 0,
    pathname: str("pathname"),
    queryString: str("query_string"),
    hashFragment: str("hash_fragment"),
    hostname: str("hostname"),
    title: str("title"),
    referrerUrl: str("referrer_url"),
    referrerHost: str("referrer_host"),
    utmSource: str("utm_source"),
    utmMedium: str("utm_medium"),
    utmCampaign: str("utm_campaign"),
    utmTerm: str("utm_term"),
    utmContent: str("utm_content"),
    isEU: !!parent.is_eu,
    country: str("country"),
    region: str("region"),
    regionCode: str("region_code"),
    city: str("city"),
    continent: str("continent"),
    postalCode: str("postal_code"),
    metroCode: str("metro_code"),
    timezone: str("timezone"),
    asOrganization: str("as_organization"),
    uaRaw: str("ua_raw"),
    browser: str("browser"),
    browserVersion: str("browser_version"),
    os: str("os"),
    osVersion: str("os_version"),
    deviceType: str("device_type"),
    language: str("language"),
    latitude: num("latitude"),
    longitude: num("longitude"),
    screenWidth: num("screen_width"),
    screenHeight: num("screen_height"),
    userId: str("user_id"),
    userName: str("user_name"),
  };
}

/** Prepare synchronously at the reducer boundary, deliver only after durable confirmation.
 * Replay never calls this adapter. No mutable state or WAL references survive preparation.
 */
export class LogDoEffects {
  constructor(
    private readonly view: LogDoRealtimeView,
    private readonly host: EffectHost,
  ) {}

  private record(actions: Action[], record: RealtimeSnapshotRecord) {
    const frozen = structuredClone(record);
    actions.push(() =>
      pushRealtimeRecordToSockets(this.host.sockets(), frozen),
    );
  }

  private event(
    actions: Action[],
    event: EventRecord,
    context: NormalizedVisitContext,
    realtime = true,
  ) {
    const record: NormalizedCustomEvent = {
      ...context,
      kind: "custom_event",
      siteId: event.siteId,
      visitId: event.visitId ?? "",
      traceId: event.traceId,
      eventId: event.eventId,
      eventName: event.eventName,
      eventDataJson: event.eventDataJson,
      receivedAt: event.receivedAt,
      eventAt: event.occurredAt,
      sequence: event.sequence ?? 0,
      // M3 linked events use the Visit's current identity, not a snapshot.
      userId: isEventRecordV4(event)
        ? context.userId
        : event.userId || context.userId,
    };
    const frozen = structuredClone(record);
    actions.push(() =>
      writeEventAnalyticsPoint(this.host.env, frozen, this.host.logger),
    );
    if (!realtime) return;
    this.record(actions, {
      ...wsContext(record),
      id: event.eventId,
      eventType: event.eventName,
      eventKind: "custom_event",
      eventAt: event.occurredAt,
      eventId: event.eventId,
      eventName: event.eventName,
      eventDataJson: event.eventDataJson,
      sequence: event.sequence ?? 0,
      status: "open",
      visibilityState: "visible",
      previousVisitId: "",
      previousVisitStartedAt: null,
    });
  }

  private standaloneEvent(actions: Action[], event: EventRecordV4) {
    this.event(
      actions,
      event,
      {
        ...emptyContext,
        siteId: event.siteId,
        sessionId: event.sessionId ?? "",
        visitorId: event.visitorId ?? "",
        userId: event.userId ?? "",
      },
      false,
    );
  }

  prepareCommittedStandalone(
    events: readonly EventRecordV4[],
  ): PreparedEffects {
    const actions: Action[] = [];
    for (const event of events) this.standaloneEvent(actions, event);
    return this.prepared(actions);
  }

  private prepared(actions: Action[]): PreparedEffects {
    let delivered = false;
    return async () => {
      if (delivered) return;
      delivered = true;
      for (const action of actions) {
        try {
          await action();
        } catch (error) {
          this.host.report(error);
        }
      }
    };
  }

  prepare(
    parent: CoreLine,
    effects: readonly ReducerEffect[],
  ): PreparedEffects {
    const actions: Action[] = [];
    const context = (id: string) => {
      const current = this.view.visitContext(id);
      if (!current) throw new Error("Missing LogDO effect Visit " + id);
      return current;
    };
    for (const effect of effects) {
      const line = effect.source ?? parent;
      try {
        switch (effect.kind) {
          case "pageview": {
            if (line.k !== "pv") throw new Error("Invalid pageview effect");
            const record = structuredClone(line.r);
            const sessionPageIndex = effect.sessionPageIndex;
            actions.push(() =>
              writeTrafficPageviewFact(
                this.host.env,
                {
                  record,
                  sessionPageIndex,
                  sessionViewCount: sessionPageIndex,
                },
                this.host.logger,
              ),
            );
            this.record(actions, {
              ...wsContext(record),
              id: record.visitId,
              eventType: "visit",
              eventKind: "pageview",
              eventAt: record.startedAt,
              status: "open",
              visibilityState: "visible",
            });
            break;
          }
          case "visit_finalized": {
            const { pageview } = context(effect.visit.visitId);
            const f = effect.visit;
            const snapshot = {
              ...pageviewTrafficSnapshot(pageview),
              perfTtfbMs: f.perfTtfbMs,
              perfFcpMs: f.perfFcpMs,
              perfLcpMs: f.perfLcpMs,
              perfCls: f.perfCls,
              perfInpMs: f.perfInpMs,
            };
            // Explicit leave AE historically uses supplied performance even
            // when performanceVisitId refers to a different Visit.
            if (line.k === "leave" && line.r.performance) {
              const p = line.r.performance;
              snapshot.perfTtfbMs = p.ttfb ?? snapshot.perfTtfbMs;
              snapshot.perfFcpMs = p.fcp ?? snapshot.perfFcpMs;
              snapshot.perfLcpMs = p.lcp ?? snapshot.perfLcpMs;
              snapshot.perfCls = p.cls ?? snapshot.perfCls;
              snapshot.perfInpMs = p.inp ?? snapshot.perfInpMs;
            }
            const input = {
              visit: snapshot,
              receivedAt: effect.receivedAt,
              endedAt: f.endedAt,
              durationMs: f.durationMs,
              durationSource: f.durationSource,
              exitReason: f.exitReason,
            };
            actions.push(() =>
              writeTrafficVisitFinalizedFact(
                this.host.env,
                input,
                this.host.logger,
              ),
            );
            break;
          }
          case "duration_finalized": {
            const fact: [string, number, number] = [
              effect.visitId,
              effect.startedAt,
              effect.durationMs,
            ];
            if (effect.durationMs > 0)
              actions.push(() =>
                pushDurationFinalizationToSockets(this.host.sockets(), fact),
              );
            break;
          }
          case "presence_leave": {
            const { visit, pageview } = context(effect.visitId);
            const explicit = line.k === "leave" ? line.r : undefined;
            this.record(actions, {
              ...wsContext(pageview),
              id: "leave:" + effect.visitId,
              eventType: WS_PRESENCE_LEAVE_EVENT,
              eventKind: "leave",
              eventAt: effect.eventAt,
              traceId: "",
              receivedAt: explicit?.receivedAt ?? null,
              previousVisitId: "",
              previousVisitStartedAt: null,
              userId: visit.userId,
              userName: visit.userName,
              status: "complete",
              hiddenAt: null,
              endedAt: effect.eventAt,
              finalizedAt: effect.eventAt,
              durationMs: visit.durationMs,
              durationSource: visit.durationSource,
              exitReason: visit.exitReason,
              leaveAt: effect.eventAt,
              performanceVisitId: explicit?.performanceVisitId,
              performance: explicit?.performance,
            });
            break;
          }
          case "visibility": {
            if (line.k !== "vis") throw new Error("Invalid visibility effect");
            const { visit, pageview } = context(effect.visitId);
            this.record(actions, {
              ...wsContext(pageview),
              id: `visibility:${effect.visitId}:${effect.eventAt}:${effect.state}`,
              eventType: "visibility",
              eventKind: "visibility",
              eventAt: effect.eventAt,
              traceId: line.r.traceId,
              receivedAt: line.r.receivedAt,
              previousVisitId: "",
              previousVisitStartedAt: null,
              userId: visit.userId,
              userName: visit.userName,
              status: effect.state === "hidden" ? "hidden_pending" : "open",
              hiddenAt: effect.state === "hidden" ? effect.eventAt : null,
              visibilityState: effect.state,
            });
            break;
          }
          case "identify": {
            if (line.k !== "id") throw new Error("Invalid identify effect");
            const local = effect.known
              ? context(effect.visitId).pageview
              : undefined;
            this.record(actions, {
              ...wsContext(emptyContext),
              id: `identify:${effect.visitId}:${line.r.receivedAt}`,
              eventType: "identify",
              eventKind: "identify",
              eventAt: line.r.receivedAt,
              siteId: line.r.siteId,
              visitId: effect.visitId,
              traceId: line.r.traceId,
              receivedAt: line.r.receivedAt,
              startedAt: null,
              isEU: null,
              sessionId: local?.sessionId ?? "",
              visitorId: local?.visitorId ?? "",
              userId: line.r.userId,
              userName: line.r.userName,
            });
            break;
          }
          case "event": {
            const event =
              effect.record ?? (line.k === "ev" ? line.r : undefined);
            if (!event) throw new Error("Missing LogDO event effect record");
            const local =
              effect.visitId === null
                ? undefined
                : isEventRecordV4(event)
                  ? this.view.visitContext(effect.visitId)
                  : context(effect.visitId);
            if (local) {
              this.event(actions, event, {
                ...local.pageview,
                userId: local.visit.userId,
                userName: local.visit.userName,
              });
            } else if (isEventRecordV4(event)) {
              // A standalone or not-yet-local M3 event: AE gets its explicit
              // identity only. Realtime stays Visit-centric and is skipped.
              if (!event.deferStandaloneAnalytics)
                this.standaloneEvent(actions, event);
            }
            break;
          }
          case "session_ended": {
            const last = this.view.visitContext(
              effect.session.lastVisitId,
            )?.pageview;
            const input = structuredClone({
              ...effect.session,
              receivedAt: effect.receivedAt,
              endedAt: effect.endedAt,
              lastVisit: last,
            });
            actions.push(() =>
              writeTrafficSessionEndedFact(
                this.host.env,
                input,
                this.host.logger,
              ),
            );
            break;
          }
        }
      } catch (error) {
        this.host.report(error);
      }
    }
    return this.prepared(actions);
  }

  prepareDependencies(
    events: readonly ResolvedDependencyEvent[],
  ): PreparedEffects {
    const actions: Action[] = [];
    for (const { record, parent } of events) {
      try {
        this.event(actions, record, parentContext(parent));
      } catch (error) {
        this.host.report(error);
      }
    }
    return this.prepared(actions);
  }
}

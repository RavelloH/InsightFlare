import type { CollectPerformanceQualityV1 } from "@insightflare/sdk-core/collect-batch-v1";

import type { ConversationAgent } from "@/lib/edge/ai/agent/durable-object";
import type { AiUsageLedger } from "@/lib/edge/ai/ledger";
import type { AggregationStepBinding } from "@/lib/edge/events/aggregation/loopback";
import type { TaskRunner } from "@/lib/edge/scheduled-tasks/task-runner";

export interface Env {
  DB: D1Database;
  /** Same-Worker loopback (`ctx.exports`), injected for scheduled tasks only. */
  EVENT_AGGREGATION_STEPS?: AggregationStepBinding;
  /** Set to 0 to force in-process aggregation steps (A/B drills, rollback). */
  EVENT_AGGREGATION_LOOPBACK?: string;
  INGEST_DO: DurableObjectNamespace;
  /** One instance per scheduled task. */
  TASK_RUNNER_DO?: DurableObjectNamespace<TaskRunner>;
  /** Workers AI; absent locally, in the demo and on older installations. */
  AI?: Ai;
  AI_LEDGER_DO?: DurableObjectNamespace<AiUsageLedger>;
  /** One instance per user, with their conversations. */
  AI_AGENT_DO?: DurableObjectNamespace<ConversationAgent>;
  REQUEST_ANALYTICS?: AnalyticsEngineDataset;
  TRAFFIC_ANALYTICS?: AnalyticsEngineDataset;
  EVENT_ANALYTICS?: AnalyticsEngineDataset;
  INVOCATION_METRICS?: AnalyticsEngineDataset;
  ARCHIVE_BUCKET?: R2Bucket;
  MAIN_SECRET?: string;
  DAILY_SALT_SECRET?: string;
  DEMO_MODE?: string;
  DISABLE_CRON_TASKS?: string;
  /** Application soft per-invocation subrequest guard for `site_insights` (defaults to 50; distinct from Cloudflare Workers limits: Free 50 external / 1,000 internal, Paid 10,000 default). */
  TASK_SUBREQUEST_LIMIT?: string;
  /** Set to 1 to allow saving notification channels; delivery is not built yet. */
  INSIGHTFLARE_NOTIFICATION_CHANNELS?: string;
  DISABLE_AUTOMATIC_ISSUE_FEEDBACK?: string;
  /** Legacy environment override, retained for existing deployments. */
  DISABLE_PERFORMANCE_REPORTING?: string;
  /** Explicit rollout gate until the official receiver has been verified. */
  ADMIN_WS_TOKEN?: string;
  PARQUET_WASM_URL?: string;
  MAP_RELAY_BASE_URL?: string;
  /** Browser-side services; see src/lib/external-services.ts. */
  CANIUSE_API_BASE_URL?: string;
  GEO_LOCALE_API_BASE_URL?: string;
  SITE_META_API_BASE_URL?: string;
  /** Daily exchange rates; see src/lib/edge/events/exchange-rates.ts. */
  EXCHANGE_RATE_API_BASE_URL?: string;
  BOOTSTRAP_ADMIN_PASSWORD?: string;
  SESSION_WINDOW_MINUTES?: string;
  SCRIPT_CACHE_TTL_SECONDS?: string;
  SITE_SETTINGS_KV?: KVNamespace;
  INSIGHTFLARE_LOGIN_TURNSTILE_DISABLED?: string;
  INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED?: string;
  /** Analytics Engine reader account set by the deployment; overrides the admin setting. */
  INSIGHTFLARE_AE_ACCOUNT_ID?: string;
  /** Analytics Engine reader API token (Worker secret), paired with INSIGHTFLARE_AE_ACCOUNT_ID. */
  INSIGHTFLARE_AE_API_TOKEN?: string;
  INSIGHTFLARE_E2E?: string;
  INSIGHTFLARE_E2E_NOW?: string;
  INSIGHTFLARE_E2E_CONTROL_TOKEN?: string;
  INSIGHTFLARE_E2E_TEST_SITE_URL?: string;
  INSIGHTFLARE_E2E_CLOUDFLARE_API_URL?: string;
  INSIGHTFLARE_E2E_RESEND_API_URL?: string;
  INSIGHTFLARE_E2E_TURNSTILE_SITEVERIFY_URL?: string;
}

export interface SerializedRequestPayload {
  method: string;
  url: string;
  headers: Record<string, string>;
  cf: Record<string, unknown> | null;
  body: string;
  receivedAt: number;
}

export interface IngestTracePayload {
  id: string;
  source: string;
  acceptedAt: number;
}

export type TrackerPayloadKind =
  | "pageview"
  | "leave"
  | "visibility"
  | "custom_event"
  | "identify"
  | "performance";

export interface TrackerPerformancePayload {
  ttfb?: number;
  fcp?: number;
  lcp?: number;
  cls?: number;
  inp?: number;
}

export interface TrackerUaBrandVersion {
  brand?: string;
  version?: string;
}

export interface TrackerUaClientHints {
  brands?: TrackerUaBrandVersion[];
  fullVersionList?: TrackerUaBrandVersion[];
  mobile?: boolean;
  platform?: string;
  platformVersion?: string;
  model?: string;
  formFactors?: string[];
}

export interface TrackerClientPayload {
  siteId?: string;
  kind?: TrackerPayloadKind;
  visitId?: string;
  previousVisitId?: string;
  performanceVisitId?: string;
  eventId?: string;
  sequence?: number;
  navigation?: string;
  timestamp?: number;
  startedAt?: number;
  pathname?: string;
  query?: string;
  hash?: string;
  hostname?: string;
  title?: string;
  language?: string;
  timezone?: string;
  screenWidth?: number;
  screenHeight?: number;
  referrerUrl?: string;
  visitorId?: string;
  userId?: string;
  userName?: string;
  durationMs?: number;
  exitReason?: string;
  visibilityState?: string;
  eventName?: string;
  eventData?: unknown;
  performance?: TrackerPerformancePayload;
  /** Validated metadata from a POST /submit performance report. */
  performanceQuality?: CollectPerformanceQualityV1;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  uaClientHints?: TrackerUaClientHints;
  collectToken?: string;
  /** Set only by the POST /submit adapter; /collect strips both fields. */
  revision?: number;
  clearUser?: boolean;
}

export interface IngestEnvelope {
  request: SerializedRequestPayload;
  client: TrackerClientPayload;
  trace?: IngestTracePayload;
}

export interface IngestEnvelopePayload extends IngestEnvelope {
  /** Collector-owned only. Path aliases can collapse formerly distinct routing addresses. */
  exactPriorVisit?: true;
  request: SerializedRequestPayload;
  client: TrackerClientPayload;
  trace?: IngestTracePayload;
}

export interface NormalizedVisitContext {
  traceId?: string;
  siteId: string;
  visitId: string;
  visitorId: string;
  userId?: string;
  userName?: string;
  sessionId: string;
  startedAt: number;
  pathname: string;
  queryString: string;
  hashFragment: string;
  hostname: string;
  title: string;
  referrerUrl: string;
  referrerHost: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string;
  utmContent: string;
  isEU: boolean;
  country: string;
  region: string;
  regionCode: string;
  city: string;
  continent: string;
  latitude: number | null;
  longitude: number | null;
  postalCode: string;
  metroCode: string;
  timezone: string;
  asOrganization: string;
  uaRaw: string;
  browser: string;
  browserVersion: string;
  os: string;
  osVersion: string;
  deviceType: string;
  screenWidth: number | null;
  screenHeight: number | null;
  language: string;
}

export interface NormalizedPageview extends NormalizedVisitContext {
  kind: "pageview";
  previousVisitId: string;
  previousVisitStartedAt: number | null;
  receivedAt: number;
}

export interface NormalizedLeave {
  kind: "leave";
  traceId?: string;
  siteId: string;
  visitId: string;
  performanceVisitId: string;
  receivedAt: number;
  leaveAt: number;
  durationMs: number | null;
  exitReason: string;
  performance: TrackerPerformancePayload | null;
  /** Performance-only report: updates metrics and never closes the Visit. */
  performanceOnly?: true;
  /** Submit-path per-Visit revision; absent for legacy /collect records. */
  revision?: number;
}

export interface NormalizedVisibility {
  kind: "visibility";
  traceId?: string;
  siteId: string;
  visitId: string;
  visibilityState: "hidden" | "visible";
  receivedAt: number;
  eventAt: number;
  revision?: number;
}

export interface NormalizedCustomEvent extends NormalizedVisitContext {
  kind: "custom_event";
  eventId: string;
  sequence: number;
  receivedAt: number;
  eventAt: number;
  eventName: string;
  eventDataJson: string;
}

export interface NormalizedIdentify {
  kind: "identify";
  traceId?: string;
  siteId: string;
  visitId: string;
  userId: string;
  userName: string;
  receivedAt: number;
  revision?: number;
}

export type NormalizedIngestRecord =
  | NormalizedPageview
  | NormalizedLeave
  | NormalizedVisibility
  | NormalizedCustomEvent
  | NormalizedIdentify;

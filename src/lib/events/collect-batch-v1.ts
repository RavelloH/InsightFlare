import { isPwaEvent } from "@/lib/events/pwa";

import { ANCHOR_NAVIGATION, UI_INTERACTION } from "./anchor-ui";
import { ENGAGEMENT_EVENT_NAME } from "./engagement";
/**
 * Browser CollectBatch V1, shared wire contract. No Worker, DOM, database,
 * Zod or package-runtime dependency. This does not authorize collection.
 * The authoritative server validates each public /submit batch atomically.
 */
import { DOWNLOAD_WITHHELD_PATH, FILE_DOWNLOAD_NAME } from "./file-download";
import { FILE_SELECTION_NAME } from "./file-selection";
import { linkFeatureFor } from "./link-observations";
import { isMediaEventName, MEDIA_WITHHELD_PATH } from "./media";
import { printNetworkEvent } from "./print-network";
import {
  isObservationPath,
  NOT_FOUND_EVENT_NAME,
  resolveEventName,
} from "./registry";
import {
  SITE_SEARCH_EVENT_NAME,
  SITE_SEARCH_WITHHELD_PATH,
} from "./site-search";
import { WEBMCP_EVENT_NAME, WEBMCP_WITHHELD_PATH } from "./webmcp";

export const COLLECT_BATCH_VERSION = 1 as const;
export const COLLECT_BATCH_LIMITS = {
  maxBodyBytes: 48 * 1024,
  maxRecords: 20,
  maxTokenLength: 4096,
  maxIdLength: 128,
  maxNameLength: 120,
  maxPropertiesBytes: 8 * 1024,
  maxPropertiesNodes: 200,
  maxPropertiesValues: 100,
  maxPropertiesDepth: 6,
  maxArrayLength: 50,
  maxKeyLength: 120,
  maxStringLength: 500,
  maxPastMs: 24 * 60 * 60 * 1000,
  maxFutureMs: 5 * 60 * 1000,
} as const;
export type CollectJson =
  | null
  | boolean
  | number
  | string
  | CollectJson[]
  | { [key: string]: CollectJson };
export type CollectProperties = { [key: string]: CollectJson };
export type CollectIdentity =
  | { kind: "visit"; visitId: string }
  | {
      kind: "standalone";
      visitorId?: string | null;
      sessionId?: string | null;
      userId?: string | null;
    };
/** Context is a capture-time snapshot, not server authority. A validated
 * Origin and project authorization must independently confirm its hostname. */
export interface CollectUaClientHints {
  brands?: { brand: string; version: string }[];
  fullVersionList?: { brand: string; version: string }[];
  mobile?: boolean;
  platform?: string;
  platformVersion?: string;
  model?: string;
  formFactors?: string[];
}
export interface CollectContextV1 {
  hostname: string;
  pathname: string;
  query?: string;
  hash?: string;
  title?: string;
  referrerUrl?: string;
  language?: string;
  timezone?: string;
  screenWidth?: number | null;
  screenHeight?: number | null;
  uaClientHints?: CollectUaClientHints;
}
export interface CollectPerformanceV1 {
  ttfb: number | null;
  fcp: number | null;
  lcp: number | null;
  cls: number | null;
  inp: number | null;
}
interface CollectBase {
  recordId: string;
  occurredAt: number;
  context: CollectContextV1;
}
/** eventId is derived from recordId; no redundant caller-controlled ID. */
export type CollectEventV1 = CollectBase & {
  /** Optional projection source; never an authority to write revenue or system events. */
  bridge?: "dataLayer" | "commerce" | "customDom";
  kind: "event";
  name: string;
  properties: CollectProperties;
  identity: CollectIdentity;
};
export type CollectPageviewV1 = CollectBase & {
  kind: "pageview";
  visitId: string;
  startedAt: number;
  visitorId?: string | null;
  userId?: string | null;
  userName?: string | null;
  previousVisitId?: string | null;
  navigation?: "initial" | "route" | "restore";
};
type CollectRevision = CollectBase & { visitId: string; revision: number };
export type CollectVisibilityV1 = CollectRevision & {
  kind: "visibility";
  state: "visible" | "hidden";
};
export type CollectLeaveV1 = CollectRevision & {
  kind: "leave";
  reason: "pagehide" | "route" | "manual" | "timeout";
  durationMs?: number | null;
};
export type CollectIdentifyV1 = CollectRevision & {
  kind: "identify";
  userId: string | null;
  userName?: string | null;
};
export type CollectPerformanceRecordV1 = CollectRevision & {
  kind: "performance";
  metrics: CollectPerformanceV1;
};
export type CollectRecordV1 =
  | CollectEventV1
  | CollectPageviewV1
  | CollectVisibilityV1
  | CollectLeaveV1
  | CollectIdentifyV1
  | CollectPerformanceRecordV1;
export interface CollectBatchV1 {
  version: typeof COLLECT_BATCH_VERSION;
  siteId: string;
  collectToken: string;
  records: CollectRecordV1[];
}
export type CollectPublicIssue = {
  index: number;
  field: string;
  code:
    | "invalid_field"
    | "unknown_field"
    | "duplicate_record_id"
    | "reserved_event_name"
    | "invalid_properties"
    | "invalid_time";
};
export type CollectPublicError =
  | { status: 400; code: "invalid_envelope" | "unsupported_version" }
  | { status: 401; code: "invalid_collect_token" }
  | { status: 413; code: "batch_too_large" }
  | { status: 422; code: "invalid_records"; issues: CollectPublicIssue[] }
  | { status: 429; code: "rate_limited" }
  | { status: 503; code: "temporarily_unavailable" };
export type CollectBatchValidation =
  | { ok: true; batch: CollectBatchV1 }
  | { ok: false; error: CollectPublicError };
type Obj = Record<string, unknown>;
const L = COLLECT_BATCH_LIMITS;
const own = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k);
function object(v: unknown): v is Obj {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype ||
      Object.getPrototypeOf(v) === null)
  );
}
function text(v: unknown, max: number, nonempty = false): v is string {
  return (
    typeof v === "string" &&
    v.length <= max &&
    (!nonempty || (v.trim() === v && v.length > 0)) &&
    !Array.from(v).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  );
}
function id(v: unknown): v is string {
  return text(v, L.maxIdLength, true);
}
function integer(
  v: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): v is number {
  return (
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max
  );
}
function finite(v: unknown): v is number {
  return (
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= 0 &&
    v <= Number.MAX_SAFE_INTEGER
  );
}
function nullable(v: unknown, predicate: (value: unknown) => boolean) {
  return v === null || predicate(v);
}
function optional(o: Obj, key: string, predicate: (value: unknown) => boolean) {
  return !own(o, key) || predicate(o[key]);
}
function only(o: Obj, keys: readonly string[]) {
  return Object.keys(o).every((k) => keys.includes(k));
}
function byteLength(s: string) {
  return new TextEncoder().encode(s).byteLength;
}
function time(v: unknown, nowMs?: number): v is number {
  return (
    integer(v, 1) &&
    (nowMs === undefined ||
      (v >= nowMs - L.maxPastMs && v <= nowMs + L.maxFutureMs))
  );
}
function properties(v: unknown): boolean {
  if (!object(v)) return false;
  let nodes = 0,
    values = 0;
  function walk(x: unknown, depth: number): boolean {
    if (++nodes > L.maxPropertiesNodes || depth > L.maxPropertiesDepth)
      return false;
    if (Array.isArray(x))
      return (
        x.length <= L.maxArrayLength && x.every((item) => walk(item, depth + 1))
      );
    if (object(x))
      return Object.entries(x).every(
        ([key, item]) => key.length <= L.maxKeyLength && walk(item, depth + 1),
      );
    if (++values > L.maxPropertiesValues) return false;
    return (
      x === null ||
      typeof x === "boolean" ||
      (typeof x === "string" && x.length <= L.maxStringLength) ||
      (typeof x === "number" &&
        Number.isFinite(x) &&
        Math.abs(x) <= Number.MAX_SAFE_INTEGER)
    );
  }
  if (!walk(v, 0)) return false;
  try {
    return byteLength(JSON.stringify(v)) <= L.maxPropertiesBytes;
  } catch {
    return false;
  }
}
function clientHints(v: unknown): boolean {
  if (
    !object(v) ||
    !only(v, [
      "brands",
      "fullVersionList",
      "mobile",
      "platform",
      "platformVersion",
      "model",
      "formFactors",
    ])
  )
    return false;
  const brands = (x: unknown) =>
    Array.isArray(x) &&
    x.length <= 8 &&
    x.every(
      (item) =>
        object(item) &&
        only(item, ["brand", "version"]) &&
        text(item.brand, 80, true) &&
        text(item.version, 80, true),
    );
  return (
    optional(v, "brands", brands) &&
    optional(v, "fullVersionList", brands) &&
    optional(v, "mobile", (x) => typeof x === "boolean") &&
    optional(v, "platform", (x) => text(x, 80)) &&
    optional(v, "platformVersion", (x) => text(x, 80)) &&
    optional(v, "model", (x) => text(x, 120)) &&
    optional(
      v,
      "formFactors",
      (x) =>
        Array.isArray(x) &&
        x.length <= 8 &&
        x.every((item) => text(item, 40, true)),
    )
  );
}
function context(v: unknown): boolean {
  if (
    !object(v) ||
    !only(v, [
      "hostname",
      "pathname",
      "query",
      "hash",
      "title",
      "referrerUrl",
      "language",
      "timezone",
      "screenWidth",
      "screenHeight",
      "uaClientHints",
    ])
  )
    return false;
  if (
    !text(v.hostname, 255, true) ||
    !text(v.pathname, 2048, true) ||
    !v.pathname.startsWith("/")
  )
    return false;
  try {
    const u = new URL("https://" + v.hostname);
    if (
      u.hostname !== v.hostname.toLowerCase() ||
      u.host !== u.hostname ||
      u.pathname !== "/" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      return false;
  } catch {
    return false;
  }
  const fields = {
    query: 2048,
    hash: 1024,
    title: 1024,
    referrerUrl: 2000,
    language: 120,
    timezone: 120,
  };
  return (
    Object.entries(fields).every(([k, max]) =>
      optional(v, k, (x) => text(x, max)),
    ) &&
    optional(v, "uaClientHints", clientHints) &&
    ["screenWidth", "screenHeight"].every((k) =>
      optional(v, k, (x) => nullable(x, (y) => integer(y, 0, 100_000))),
    )
  );
}
function identity(v: unknown): boolean {
  if (!object(v)) return false;
  if (v.kind === "visit") return only(v, ["kind", "visitId"]) && id(v.visitId);
  if (
    v.kind !== "standalone" ||
    !only(v, ["kind", "visitorId", "sessionId", "userId"])
  )
    return false;
  return (
    ["visitorId", "sessionId"].every((k) =>
      optional(v, k, (x) => nullable(x, id)),
    ) && optional(v, "userId", (x) => nullable(x, (y) => text(y, 255, true)))
  );
}
function metrics(v: unknown): boolean {
  const keys = ["ttfb", "fcp", "lcp", "cls", "inp"];
  return (
    object(v) &&
    only(v, keys) &&
    keys.every((k) => own(v, k) && nullable(v[k], finite))
  );
}
const base = ["kind", "recordId", "occurredAt", "context"];
const fields: Record<CollectRecordV1["kind"], readonly string[]> = {
  event: [...base, "name", "properties", "identity", "bridge"],
  pageview: [
    ...base,
    "visitId",
    "startedAt",
    "visitorId",
    "userId",
    "userName",
    "previousVisitId",
    "navigation",
  ],
  visibility: [...base, "visitId", "revision", "state"],
  leave: [...base, "visitId", "revision", "reason", "durationMs"],
  identify: [...base, "visitId", "revision", "userId", "userName"],
  performance: [...base, "visitId", "revision", "metrics"],
};
/** Validate a JSON-compatible object before any policy/ingestion. The raw
 * HTTP adapter must additionally reject duplicate JSON keys and invalid UTF-8. */
export function validateCollectBatchV1(
  raw: unknown,
  nowMs?: number,
): CollectBatchValidation {
  const fail = (error: CollectPublicError): CollectBatchValidation => ({
    ok: false,
    error,
  });
  if (
    !object(raw) ||
    !only(raw, ["version", "siteId", "collectToken", "records"]) ||
    !id(raw.siteId) ||
    !Array.isArray(raw.records)
  )
    return fail({ status: 400, code: "invalid_envelope" });
  if (raw.version !== COLLECT_BATCH_VERSION)
    return fail({ status: 400, code: "unsupported_version" });
  if (!text(raw.collectToken, L.maxTokenLength, true))
    return fail({ status: 401, code: "invalid_collect_token" });
  if (!raw.records.length)
    return fail({ status: 400, code: "invalid_envelope" });
  if (raw.records.length > L.maxRecords)
    return fail({ status: 413, code: "batch_too_large" });
  const issues: CollectPublicIssue[] = [];
  const seen = new Set<string>();
  raw.records.forEach((r, index) => {
    const issue = (
      field: string,
      code: CollectPublicIssue["code"] = "invalid_field",
    ) => {
      issues.push({ index, field, code });
    };
    if (
      !object(r) ||
      typeof r.kind !== "string" ||
      !Object.prototype.hasOwnProperty.call(fields, r.kind)
    ) {
      issue("kind");
      return;
    }
    const kind = r.kind as CollectRecordV1["kind"];
    if (!only(r, fields[kind])) issue("record", "unknown_field");
    if (!id(r.recordId)) issue("recordId");
    else if (seen.has(r.recordId)) issue("recordId", "duplicate_record_id");
    else seen.add(r.recordId);
    if (!time(r.occurredAt, nowMs)) issue("occurredAt", "invalid_time");
    if (!context(r.context)) issue("context");
    if (kind === "event") {
      if (
        own(r, "bridge") &&
        (!(
          r.bridge === "commerce" ||
          r.bridge === "dataLayer" ||
          r.bridge === "customDom"
        ) ||
          typeof r.name !== "string" ||
          /^[#@]/.test(r.name))
      )
        issue("bridge");
      if (!text(r.name, L.maxNameLength, true)) issue("name");
      else if (!resolveEventName(r.name, "browser").ok)
        issue("name", "reserved_event_name");
      if (!properties(r.properties)) issue("properties", "invalid_properties");
      else if (typeof r.name === "string") {
        const resolution = resolveEventName(r.name, "browser");
        if (
          resolution.ok &&
          resolution.definition &&
          !resolution.definition.validate(
            r.properties as Record<string, unknown>,
            () => undefined,
          )
        )
          issue("properties", "invalid_properties");
      }
      if (
        (r.name === "#form_field" ||
          r.name === "#copy" ||
          r.name === "#form_start" ||
          r.name === "#form_submit") &&
        (!object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== "/__insightflare_path_withheld__")
      )
        issue("context");
      if (
        r.name === "#form_field" &&
        (!object(r.identity) || !only(r.identity, ["kind", "visitId"]))
      )
        issue("identity");
      if (
        r.name === NOT_FOUND_EVENT_NAME &&
        (!object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          !isObservationPath(r.context.pathname))
      )
        issue("context");
      if (
        (r.name === FILE_DOWNLOAD_NAME ||
          r.name === FILE_SELECTION_NAME ||
          linkFeatureFor(r.name) !== undefined) &&
        (!object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== DOWNLOAD_WITHHELD_PATH ||
          !object(r.identity) ||
          !only(r.identity, ["kind", "visitId"]))
      )
        issue("context");
      if (r.name === ENGAGEMENT_EVENT_NAME) {
        if (
          !object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== "/__insightflare_path_withheld__"
        )
          issue("context");
        if (
          !object(r.identity) ||
          !only(r.identity, ["kind", "visitId"]) ||
          r.identity.kind !== "visit"
        )
          issue("identity");
      }
      if (
        r.name === SITE_SEARCH_EVENT_NAME &&
        (!object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== SITE_SEARCH_WITHHELD_PATH ||
          !object(r.identity) ||
          !only(r.identity, ["kind", "visitId"]))
      )
        issue("context");
      if (
        r.name === WEBMCP_EVENT_NAME ||
        r.name === ANCHOR_NAVIGATION ||
        r.name === UI_INTERACTION ||
        isPwaEvent(r.name) ||
        printNetworkEvent(r.name)
      ) {
        if (
          !object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== WEBMCP_WITHHELD_PATH
        )
          issue("context");
        if (
          !object(r.identity) ||
          r.identity.kind !== "standalone" ||
          !only(r.identity, ["kind"])
        )
          issue("identity");
      }
      if (
        (r.name === "#copy" ||
          r.name === "#form_start" ||
          r.name === "#form_submit") &&
        (!object(r.identity) || !only(r.identity, ["kind", "visitId"]))
      )
        issue("identity");
      if (isMediaEventName(r.name)) {
        if (
          !object(r.context) ||
          !only(r.context, ["hostname", "pathname"]) ||
          r.context.pathname !== MEDIA_WITHHELD_PATH
        )
          issue("context");
        if (
          !object(r.identity) ||
          r.identity.kind !== "standalone" ||
          !only(r.identity, ["kind"])
        )
          issue("identity");
      }
      if (!identity(r.identity)) issue("identity");
      return;
    }
    if (!id(r.visitId)) issue("visitId");
    if (kind === "pageview") {
      if (
        !time(r.startedAt, nowMs) ||
        !integer(r.occurredAt, 1) ||
        r.startedAt > r.occurredAt
      )
        issue("startedAt", "invalid_time");
      if (!optional(r, "visitorId", (x) => nullable(x, id))) issue("visitorId");
      if (!optional(r, "userId", (x) => nullable(x, (y) => text(y, 255, true))))
        issue("userId");
      if (!optional(r, "userName", (x) => nullable(x, (y) => text(y, 255))))
        issue("userName");
      if (
        !optional(r, "previousVisitId", (x) => nullable(x, id)) ||
        (r.previousVisitId != null && r.previousVisitId === r.visitId)
      )
        issue("previousVisitId");
      if (
        !optional(
          r,
          "navigation",
          (x) => x === "initial" || x === "route" || x === "restore",
        )
      )
        issue("navigation");
      return;
    }
    if (!integer(r.revision, 1)) issue("revision");
    if (kind === "visibility" && r.state !== "visible" && r.state !== "hidden")
      issue("state");
    if (kind === "leave") {
      if (
        !["pagehide", "route", "manual", "timeout"].includes(String(r.reason))
      )
        issue("reason");
      if (!optional(r, "durationMs", (x) => nullable(x, finite)))
        issue("durationMs");
    }
    if (kind === "identify") {
      if (!own(r, "userId") || !nullable(r.userId, (x) => text(x, 255, true)))
        issue("userId");
      if (!optional(r, "userName", (x) => nullable(x, (y) => text(y, 255))))
        issue("userName");
    }
    if (kind === "performance" && !metrics(r.metrics)) issue("metrics");
  });
  if (issues.length)
    return fail({ status: 422, code: "invalid_records", issues });
  try {
    if (byteLength(JSON.stringify(raw)) > L.maxBodyBytes)
      return fail({ status: 413, code: "batch_too_large" });
  } catch {
    return fail({ status: 400, code: "invalid_envelope" });
  }
  return { ok: true, batch: raw as unknown as CollectBatchV1 };
}

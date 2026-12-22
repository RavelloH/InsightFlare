// InsightFlare browser SDK kernel (always delivered).
//
// Owns installation, privacy mode, the public API, record capture and direct
// delivery to POST /submit with one passive 401 renewal. Optional features
// only reach into the kernel through these exports; the kernel never names a
// feature. Properties ending in "_" are internal and mangled at build time.
//
// `cfg` is provided by the assembly wrapper
// `(cfg=>{ ...kernel, features, boot... })(<server JSON>)`.

import type {
  CollectContextV1,
  CollectProperties,
  CollectRecordV1,
  CollectUaClientHints,
} from "@insightflare/sdk-core/collect-batch-v1";
import { compileUrlParameterProjection } from "@insightflare/sdk-config/url-parameter-projection";
import type { InsightFlareV7Client, TrackerMode } from "./client";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";

declare const cfg: RuntimeConfig;

export type Mode = TrackerMode;
export type CaptureRecord = CollectRecordV1;

export interface Visit {
  id_: string;
  /** visit start (ms) */
  at_: number;
  href_: string;
  /** Approved URL for analytics; navigation always uses href_. */
  displayHref_?: string;
  excludedUrl_?: boolean;
  /** referrer recorded on the pageview */
  ref_: string;
  /** per-visit revision for visibility / leave / identify / performance */
  rev_: number;
  /** lifecycle: hidden since (ms), 0 when visible */
  hidden_?: number;
  /** lifecycle: leave already recorded */
  left_?: boolean;
}

// The Worker chooses one precompiled kernel; this constant is removed
// during each build. It is not a page-owned option or a wire field.
declare const IF_PAGE_URL_HOOK: boolean;
declare const IF_TARGET_URL_HOOK: boolean;
declare const IF_OUTBOUND_URL_HOOK: boolean;
declare const IF_URL_PARAMETER_POLICY: boolean;
// Off only in the plain kernel, which the assembler never pairs with the
// observation gate or a plugin that depends on it.
declare const IF_OBSERVATION: boolean;

type UrlHookType = "page" | "internal" | "download" | "outbound";

export type TransformUrlHook = (
  url: URL,
  context: Readonly<{ type: UrlHookType }>,
) => URL | string | null;

export interface RuntimeOptions {
  /** Opt-in page URL rewrite. If the issued site policy cannot permit a
   * rewritten context, or the hook returns null/invalid data, drop the
   * URL-dependent record instead of falling back to the raw URL. */
  transformUrl?: TransformUrlHook;
  /** Legacy fallback, used only when transformUrl is absent. */
  mode?: Mode;
  /** installed ordinary collection features to keep off on this page */
  disable?: string[];
  transformPathname?: (pathname: string) => string | null;
  beforeSend?: (record: CaptureRecord) => CaptureRecord | null | false | void;
  debug?: boolean;
}

const W = window as unknown as Record<string, unknown>;
const script = document.currentScript as HTMLScriptElement;
// v6 and v7 must never both collect on one page; v7 also claims the v6 key.
if (W["__insightflare_tracker_v6__"])
  throw Error("InsightFlare: already installed");

/** Live options object; read at call time so later edits apply. */
export const options = () => (W.insightflareOptions || {}) as RuntimeOptions;
export const endpoint = new URL("/submit", script.src).href;

/** Shared mutable state. Optional features install only what they use. */
export const S: {
  mode_: Mode;
  /** privacy generation; bumps whenever collected state is invalidated */
  epoch_: number;
  visit_?: Visit | null;
  hadVisit_?: boolean;
  /** identify(): absent until a user is identified */
  user_?: string;
  userName_?: string;
  props_: CollectProperties;
  /** eligible record sink: direct POST, queue or the page-hide collector */
  deliver_: (record: CaptureRecord) => unknown;
  /** mode hooks, run in assembly order on every change and at boot */
  modes_: Array<(mode: Mode) => void>;
  locked_?: boolean;
  /** may tighten the requested mode (DNT, explicit consent) */
  modePolicy_: (requested: Mode) => Mode;
  /** set while page-hide hooks run: requests must outlive the page */
  hiding_?: boolean;
  /** page-hide queue drain: after all capture hooks, in any fragment order */
  drain_?: (unload: boolean) => void;
  defer_?: (record: CaptureRecord) => void;
  hints_?: () => CollectUaClientHints | undefined;
  ready_?: Promise<unknown>;
  visitor_?: () => string | undefined;
  log_?: (type: string, status?: number) => void;
  observation_?: {
    remember_: (record: CaptureRecord, permit: () => boolean) => void;
    filter_: (records: CaptureRecord[]) => CaptureRecord[];
    referrer_: (records: CaptureRecord[]) => "no-referrer" | undefined;
  };
  /** URL hook variants only; absent code costs ordinary sites nothing. */
  pageUrlHook_?: {
    rewritten_: WeakSet<CaptureRecord>;
    prepare_: (
      visit: Visit | null | undefined,
      epoch: number,
      opening: boolean,
    ) => URL | undefined;
    target_?: (
      input: URL,
      hook: TransformUrlHook,
      epoch: number,
      type: UrlHookType,
    ) => URL;
  };
  approvedTargetPath_?: (
    origin: string,
    pathname: string,
    type: Exclude<UrlHookType, "page">,
  ) => string | undefined;
  urlProject?: ReturnType<typeof compileUrlParameterProjection>;
  pre_?: () => void;
  /** auto-pageview installed: it opens the first Visit */
  auto_?: boolean;
  onVisit_?: (visit: Visit) => void;
  finishVitals_?: () => void;
  rotate_?: () => void;
} = {
  mode_: "active",
  epoch_: 0,
  props_: {},
  deliver_: (record) => post([record]),
  modes_: [],
  modePolicy_: (mode) => mode,
  ...(IF_URL_PARAMETER_POLICY
    ? { urlProject: compileUrlParameterProjection(cfg.urlParameterPolicy!) }
    : {}),
};

export const uuid = () => crypto.randomUUID();
export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
export const visitDuration = (visit: Visit) =>
  Math.max(0, Date.now() - visit.at_);

/** A runtime-disabled ordinary feature; unreadable options fail closed. */
export function off(feature: string) {
  try {
    return options().disable?.includes(feature);
  } catch {
    return true;
  }
}

export const allowed = () =>
  S.mode_ == "active" || (S.mode_ == "pending" && S.defer_);

/** Recheck consent after reading page-owned input. */
function admits(epoch: number) {
  syncMode();
  return epoch == S.epoch_ && allowed();
}

/** May records captured in `epoch` still be sent? Rereads live options. */
export const live = (epoch: number) => {
  syncMode();
  return S.mode_ == "active" && epoch == S.epoch_;
};

// ── delivery ──

export const body = (records: CaptureRecord[]) =>
  JSON.stringify({
    version: 1,
    siteId: cfg.site,
    collectToken: cfg.token,
    records,
  });

/** At most one renewal per consent generation; an old generation's renewal
 * can neither install its credential nor hold back a newer one. */
const renewals: Record<number, Promise<void>> = {};
/** One POST; an observed 401 may renew the credential once and resend the
 * same immutable records still permitted. Resolves false for a terminal
 * privacy drop or undefined on network failure. Requests started while the
 * page is being hidden use keepalive so they survive unload. */
export async function post(records: CaptureRecord[]) {
  const epoch = S.epoch_;
  const keepalive = !!S.hiding_;
  const request = {
    // Never send the page's cookies or HTTP credentials, even same-origin.
    credentials: "omit",
    // Keep the stricter policy for renewals and filtered resends of this batch.
    ...(IF_OBSERVATION
      ? {
          referrerPolicy:
            IF_URL_PARAMETER_POLICY ||
            (IF_PAGE_URL_HOOK &&
              records.some((record) => S.pageUrlHook_!.rewritten_.has(record)))
              ? ("no-referrer" as const)
              : S.observation_?.referrer_(records),
        }
      : {}),
  } as const;
  // Reading browser-owned signals could itself change live consent.
  const canSend = IF_OBSERVATION
    ? () =>
        live(epoch) &&
        (!S.observation_ ||
          (!!(records = S.observation_.filter_(records))[0] && live(epoch)))
    : () => live(epoch);
  const send = () =>
    fetch(endpoint, {
      ...request,
      method: "POST",
      body: body(records),
      keepalive,
    });
  try {
    // Timers (Queue) reach here without capture: reread live consent.
    if (!canSend()) return false;
    const token = cfg.token;
    let response = await send();
    if (response.status == 401 && cfg.policy) {
      if (!canSend()) return false;
      if (cfg.token == token)
        // The install URL always carries ?siteId=. The renewal response is
        // private, no-store and never executed; only a credential for the
        // same collection policy may continue this page.
        await (renewals[epoch] ??= fetch(script.src + "&if_refresh=1", request)
          .then(({ headers }) => {
            const renewed = headers.get("x-insightflare-collect-token");
            if (
              renewed &&
              headers.get("x-insightflare-tracker-policy") == cfg.policy &&
              live(epoch)
            )
              cfg.token = renewed;
          })
          .finally(() => delete renewals[epoch]));
      if (cfg.token != token) {
        if (!canSend()) return false;
        response = await send();
      }
    }
    if (live(epoch)) {
      S.log_?.("status", response.status);
      return response;
    }
    return false;
  } catch {
    // Best effort; Direct never retries.
  }
}

// ── capture ──

/** Drop credentials and the URL parts the site does not collect. */
export function cleanUrl(url: URL) {
  url.username = url.password = "";
  if (!cfg.query) url.search = "";
  if (!cfg.hash) url.hash = "";
  return url.href;
}

/** Developer path output: an absolute path or the record is dropped. */
function cleanPath(value: unknown) {
  if (typeof value != "string" || value[0] != "/") throw 0;
  return value.slice(0, 2048).split(/[?#]/, 1)[0];
}

/** Validate again after a page-owned hook. Only page paths within the
 * original origin can change; query and hash may only be removed. */
if (IF_PAGE_URL_HOOK)
  S.pageUrlHook_ = (() => {
    const rewritten_ = new WeakSet<CaptureRecord>();
    function rewrittenUrl(
      input: URL,
      hook: TransformUrlHook,
      epoch: number,
      type: UrlHookType,
    ) {
      const { origin, search, hash } = input;
      if (
        !/^https?:$/.test(input.protocol) ||
        !live(epoch) ||
        input.pathname.length > 2048 ||
        search.length > 2048 ||
        hash.length > 1024
      )
        throw 0;
      const result = hook(input, Object.freeze({ type }));
      if (!admits(epoch)) throw 0;
      const href = result instanceof URL ? result.href : result;
      if (
        typeof href !== "string" ||
        href.length > 5500 ||
        /[\s\\]/.test(href) ||
        (IF_OUTBOUND_URL_HOOK && type === "outbound" && /[?#]/.test(href)) ||
        !/^(?:\/(?!\/)|https?:\/\/)/i.test(href)
      )
        throw 0;
      const parsed = new URL(href, origin);
      if (
        parsed.origin !== origin ||
        parsed.username ||
        parsed.password ||
        parsed.pathname.startsWith("//") ||
        parsed.pathname.length > 2048
      )
        throw 0;
      cleanUrl(parsed);
      if (
        (parsed.search && parsed.search !== search) ||
        (parsed.hash && parsed.hash !== hash)
      )
        throw 0;
      return parsed;
    }

    /** Frozen display URL for Visit-bound snapshots. Standalone records still
     * require their own current page hook decision. */
    function prepare_(
      visit: Visit | null | undefined,
      epoch: number,
      opening: boolean,
    ) {
      if (visit?.displayHref_) return new URL(visit.displayHref_);
      const hook = options().transformUrl;
      if (hook === undefined) return;
      if (visit && opening) visit.excludedUrl_ = true;
      const url = new URL(visit?.href_ ?? location.href);
      cleanUrl(url);
      if (IF_URL_PARAMETER_POLICY) {
        const fields = S.urlProject!({ query: url.search, hash: url.hash });
        url.search = fields.query ?? "";
        url.hash = fields.hash ?? "";
      }
      const display = rewrittenUrl(url, hook, epoch, "page");
      if (visit && opening) visit.excludedUrl_ = false;
      return display;
    }
    return {
      rewritten_,
      prepare_,
      ...(IF_TARGET_URL_HOOK ? { target_: rewrittenUrl } : {}),
    };
  })();

/** Page context of `visit`, or of the current page outside a visit. */
function context(visit?: Visit | null, display?: URL): CollectContextV1 {
  const url =
    (IF_PAGE_URL_HOOK && display) || new URL(visit?.href_ ?? location.href);
  const referrer = visit?.ref_;
  const runtime = options();
  // A site that requested a rewrite but has not enabled the capability
  // must not silently transmit the raw URL. The validator is not shipped.
  // An unreadable option throws here too, and capture drops the record.
  if (!IF_PAGE_URL_HOOK && runtime.transformUrl !== undefined) throw 0;
  const transform =
    IF_PAGE_URL_HOOK && display ? undefined : runtime.transformPathname;
  cleanUrl(url);
  if (IF_URL_PARAMETER_POLICY) {
    const fields = S.urlProject!({ query: url.search, hash: url.hash });
    url.search = fields.query ?? "";
    url.hash = fields.hash ?? "";
  }
  return {
    hostname: url.hostname,
    pathname: cleanPath(transform ? transform(url.pathname) : url.pathname),
    query: url.search.slice(0, 2048),
    hash: url.hash.slice(0, 1024),
    title: document.title.slice(0, 1024),
    referrerUrl:
      // Referrers are absolute: document.referrer or a Visit's href.
      referrer &&
      (IF_URL_PARAMETER_POLICY
        ? (() => {
            const previous = new URL(referrer);
            cleanUrl(previous);
            if (previous.hostname === url.hostname) {
              const fields = S.urlProject!({
                query: previous.search,
                hash: previous.hash,
              });
              previous.search = fields.query ?? "";
              previous.hash = fields.hash ?? "";
            }
            return previous.href.slice(0, 2000);
          })()
        : cleanUrl(new URL(referrer)).slice(0, 2000)),
    language: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screenWidth: screen.width,
    screenHeight: screen.height,
    uaClientHints: S.hints_?.(),
  };
}

type Facts<T = CaptureRecord> = T extends CaptureRecord
  ? Omit<T, "recordId" | "occurredAt" | "context">
  : never;
type RevisionFacts<T = Facts> = T extends { revision: number }
  ? Omit<T, "visitId" | "revision">
  : never;

// Developer hooks must not re-enter capture.
let hooking = false;

/** Called only after the feature checked its authoritative received target
 * allowlists. Only the approved origin/path is passed to page-owned code. */
if (IF_TARGET_URL_HOOK)
  S.approvedTargetPath_ = (origin, pathname, type) => {
    const epoch = S.epoch_;
    if (hooking || !live(epoch)) return;
    hooking = true;
    try {
      const hook = options().transformUrl;
      if (!live(epoch)) return;
      if (hook === undefined) return pathname;
      const projected = new URL(origin + pathname);
      return S.pageUrlHook_!.target_!(projected, hook, epoch, type).pathname;
    } catch {
      syncMode();
    } finally {
      hooking = false;
    }
  };

/** Build one immutable record, apply hooks once, then route it. The deep
 * copy also takes page data (and runs its getters) inside this generation.
 * A projected caller must import the observation fragment and declare it
 * as a static feature dependency. */
export function capture(
  fields: Facts,
  visit = S.visit_,
  at = Date.now(),
  observation?: {
    context: CollectContextV1;
    /** Validate the source observation before and after page-owned hooks. */
    permitted: () => boolean;
    /** Recheck only live privacy once the record is immutable. By default,
     * conservatively retain the complete capture predicate. */
    deliveryPermitted_?: () => boolean;
  },
) {
  const projection = IF_OBSERVATION ? observation : undefined;
  // Live consent is reread before any page data or developer hook is touched.
  syncMode();
  if (hooking || !allowed()) return;
  const epoch = S.epoch_;
  hooking = true;
  try {
    // A projected observation requires the statically selected gate. A
    // hand-assembled build with missing wiring fails closed before hooks.
    if (projection && (!S.observation_ || !projection.permitted())) return;
    const display =
      IF_PAGE_URL_HOOK && !projection
        ? S.pageUrlHook_!.prepare_(visit, epoch, fields.kind === "pageview")
        : undefined;
    const record = clone({
      ...fields,
      recordId: uuid(),
      occurredAt: at,
      context:
        projection?.context ??
        (IF_PAGE_URL_HOOK ? context(visit, display) : context(visit)),
    } as CaptureRecord);
    if (IF_PAGE_URL_HOOK && display && !admits(epoch)) return;
    const hook = options().beforeSend;
    if (hook) {
      // The hook edits a copy; only page-owned content is taken back.
      const result = hook(clone(record));
      if (!result) return void syncMode();
      // Strict browser observations grant veto only, not mutation of their
      // privacy projection or the server-owned system event schema.
      if (!projection) {
        record.context.pathname = cleanPath(result.context.pathname);
        record.context.title = result.context.title?.slice(0, 1024);
        if (record.kind == "event")
          record.properties = clone((result as typeof record).properties);
      }
    }
    if (!admits(epoch) || (projection && !projection.permitted())) return;
    if (projection)
      S.observation_!.remember_(
        record,
        projection.deliveryPermitted_ ?? projection.permitted,
      );
    if (IF_PAGE_URL_HOOK && display) {
      display.pathname = record.context.pathname;
      if (display.pathname.startsWith("//") || display.pathname.length > 2048)
        return;
      record.context.pathname = display.pathname;
      if (visit && record.kind === "pageview")
        visit.displayHref_ = display.href;
      S.pageUrlHook_!.rewritten_.add(record);
    }
    S.log_?.(record.kind);
    (S.mode_ == "active" ? S.deliver_ : S.defer_!)(record);
    return record;
  } catch {
    // Hooks and unserializable data fail closed.
    syncMode();
  } finally {
    hooking = false;
  }
}

export const visitRecord = (visit: Visit, fields: RevisionFacts) =>
  capture(
    { ...fields, visitId: visit.id_, revision: ++visit.rev_ } as Facts,
    visit,
  );

export function startVisit(
  navigation?: "initial" | "route" | "restore",
  referrer = (IF_PAGE_URL_HOOK ? S.visit_?.displayHref_ : undefined) ??
    S.visit_?.href_ ??
    document.referrer,
  at = Date.now(),
  href = location.href,
) {
  const visit: Visit = {
    id_: uuid(),
    at_: at,
    href_: href,
    ref_: referrer,
    rev_: 0,
  };
  if (
    capture(
      {
        kind: "pageview",
        visitId: visit.id_,
        startedAt: at,
        visitorId: S.visitor_?.(),
        userId: S.user_,
        userName: S.user_ && S.userName_,
        previousVisitId: S.visit_?.id_,
        navigation,
      },
      visit,
      at,
    )
  ) {
    S.visit_ = visit;
    S.hadVisit_ = true;
    S.onVisit_?.(visit);
  } else if (IF_PAGE_URL_HOOK && visit.excludedUrl_ && S.mode_ === "active") {
    // A suppressed route must not give subsequent events the previous
    // Visit's URL/identity. Observe later routes without inventing a Visit.
    S.visit_ = null;
    S.hadVisit_ = true;
  }
}

// ── privacy mode ──

let once = new Set<string>();
let observed: Mode | undefined;
let requested: Mode = "active";

/** Unknown modes fail closed: nothing is collected or sent until a known
 * mode is set again. An installed privacy policy may tighten the request. */
export function setMode(next: Mode) {
  requested = next;
  if (S.locked_) return;
  const mode = S.modePolicy_(next);
  // A page-owned getter can request a different mode during a policy read.
  if (next != requested || S.mode_ == mode) return;
  // Leaving "active" or disabling forgets everything collected so far.
  if (mode == "disabled" || S.mode_ == "active") {
    S.epoch_++;
    S.visit_ = null;
    S.user_ = S.userName_ = undefined;
    S.props_ = {};
    once = new Set();
    if (mode == "disabled") S.hadVisit_ = false;
  }
  S.mode_ = mode;
  for (const hook of S.modes_) if (S.mode_ == mode) hook(mode);
}

/** A live option replaces the requested mode only when it changes. Installed
 * privacy policies are still rechecked at every existing consent checkpoint;
 * without one this repeats the current mode, which does nothing. */
export function syncMode() {
  try {
    const mode = options().mode;
    setMode((mode != observed && (observed = mode)) || requested);
  } catch {
    setMode("disabled");
  }
}

/** Live mode plus a pending SPA route, before anything is captured. */
export const settle = () => {
  syncMode();
  S.pre_?.();
};

// ── public API ──

const name = (value: unknown) =>
  typeof value == "string" ? value.trim().slice(0, 255) : "";

/** Run a public call in the current consent generation. Page input (getters,
 * hooks) may change it; state is only written if it did not. Calls made from
 * a developer hook cannot capture (see `hooking`). */
function input<T>(run: (epoch: number) => T) {
  try {
    settle();
    if (allowed()) return run(S.epoch_);
  } catch {
    // Throwing input still may have revoked consent.
    syncMode();
  }
}

const track = (event: unknown, data?: unknown, single?: boolean) =>
  !!input((epoch) => {
    const eventName = name(event);
    // trackOnce remembers at most 1000 names.
    if (!eventName || (single && (once.size > 999 || once.has(eventName))))
      return;
    const visit = S.visit_;
    // Top-level getters run here; a generation change voids the call.
    const properties = { ...S.props_, ...(typeof data == "object" && data) };
    if (
      admits(epoch) &&
      capture({
        kind: "event",
        name: eventName,
        properties,
        identity: visit
          ? { kind: "visit", visitId: visit.id_ }
          : {
              kind: "standalone",
              visitorId: S.visitor_?.(),
              userId: S.user_,
            },
      })
    ) {
      if (single) once.add(eventName);
      return 1;
    }
  });

export const api: InsightFlareV7Client = {
  version: "7",
  siteId: cfg.site,
  track,
  trackOnce: (event, data) => track(event, data, true),
  page() {
    input(() => startVisit(S.visit_ ? "route" : undefined));
  },
  identify(userId, opts) {
    input((epoch) => {
      const id = name(userId);
      const label = name(opts?.name);
      if (!admits(epoch) || !id) return;
      S.user_ = id;
      S.userName_ = label;
      if (S.visit_)
        visitRecord(S.visit_, {
          kind: "identify",
          userId: id,
          userName: label,
        });
    });
  },
  reset() {
    input((epoch) => {
      const visit = S.visit_;
      if (visit) {
        S.finishVitals_?.();
        visitRecord(visit, {
          kind: "leave",
          reason: "manual",
          durationMs: visitDuration(visit),
        });
      }
      // A hook may have revoked consent while the leave was captured.
      if (epoch != S.epoch_) return;
      S.user_ = S.userName_ = undefined;
      S.rotate_?.();
      if (visit) {
        S.visit_ = null;
        startVisit(undefined, "");
      }
    });
  },
  setGlobalProperties(props) {
    input((epoch) => {
      const next = clone({ ...S.props_, ...props }) as CollectProperties;
      if (admits(epoch)) S.props_ = next;
    });
  },
  clearGlobalProperties() {
    S.props_ = {};
  },
  setMode,
  getMode: () => (syncMode(), S.mode_),
  flush() {},
  debug() {},
};

export function boot() {
  W["__insightflare_tracker_v6__"] = W.insightflare = api;
  // Mode hooks are idempotent; run them for the initial (or live) mode.
  syncMode();
  for (const hook of S.modes_) hook(S.mode_);
}

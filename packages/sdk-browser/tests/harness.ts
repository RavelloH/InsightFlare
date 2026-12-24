// Runs the real assembled tracker (same fragments and assembler as the
// Worker) inside a fresh happy-dom Window per test, with network, storage
// and performance APIs replaced by inspectable fakes.
import { Window } from "happy-dom";
import { vi } from "vitest";

import { assembleTracker } from "../src/assemble";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";

export type Body = {
  version: number;
  siteId: string;
  records: Array<Record<string, any>>;
};

export interface Sent {
  via: "fetch" | "beacon";
  body: Body;
  init?: RequestInit;
}

export interface LoadOptions {
  config?: Partial<RuntimeConfig>;
  sampleClock?: () => number;
  options?: Record<string, unknown>;
  url?: string;
  doNotTrack?: string;
  storage?: Record<string, string>;
  storageThrows?: boolean;
  /** sessionStorage, shared by the pages of one tab */
  session?: Map<string, string>;
  /** HTTP status per fetch call (default 204); a function may also reject */
  status?: (call: number) => number | Promise<number>;
  respond?: (status: number, call: number) => Response;
  beacon?: boolean;
  /** "missing": no PerformanceObserver at all (pre-timeline browsers) */
  performance?: "supported" | "unsupported" | "missing";
  navigationStatus?: number;
  readyState?: "loading" | "complete";
  before?: (win: Window) => void;
  monotonicNow?: () => number;
  /** Simulate missing or changed fragment wiring after static assembly. */
  rewriteScript?: (code: string) => string;
}

export const BASE_CONFIG: RuntimeConfig = {
  site: "site_test",
  query: true,
  hash: true,
  window: 30 * 60 * 1000,
  respectPrivacySignals: true,
};

export function defaultConfig(features: readonly TrackerFeature[]) {
  return {
    ...BASE_CONFIG,
    ...(features.includes("htmlMedia")
      ? {
          htmlMedia: {
            mediaKeys: ["intro"],
            mediaTypes: ["audio", "video"],
            milestones: [25, 50, 75, 100],
            reportPause: true,
          },
        }
      : {}),
    ...(features.includes("siteSearch")
      ? { siteSearch: { ...DEFAULT_SITE_SEARCH, storage: true } }
      : {}),
    ...(features.includes("vitals") ? { vitals: 100 } : {}),
    ...(features.includes("fileDownloads")
      ? {
          fileDownloads: {
            extensions: ["pdf", "zip"],
            allowedPaths: [],
            excludedPaths: [],
            fileKeys: [],
          },
        }
      : {}),
    ...(features.includes("fileSelection")
      ? { fileSelection: { rules: [{ key: "attachment" }] } }
      : {}),
    ...(features.includes("notFound") ? { notFound: ["/missing"] } : {}),
    ...(features.includes("printTracking")
      ? { printTracking: { contentKeys: [], recordClose: true } }
      : {}),
    ...(features.includes("networkConnectivity")
      ? { networkConnectivity: { coarseHints: false, debounceMs: 1000 } }
      : {}),
    ...(features.includes("engagement")
      ? {
          engagement: {
            idleTimeoutMs: 30000,
            initialActivity: "require_activity" as const,
            signals: ["pointer", "keyboard"] as Array<"pointer" | "keyboard">,
            maxSegmentsPerView: 8,
            minSegmentMs: 1000,
          },
        }
      : {}),
    ...(features.includes("queue")
      ? { queue: { batch: 10, wait: 1000, retries: 2, max: 50 } }
      : {}),
    ...(features.includes("deferred")
      ? { deferred: { max: 5, ttl: 60_000 } }
      : {}),
  } satisfies RuntimeConfig;
}

export function load(
  features: readonly TrackerFeature[],
  opts: LoadOptions = {},
) {
  const win = new Window({
    url: opts.url ?? "https://example.com/start?x=1#top",
    settings: { disableJavaScriptEvaluation: true },
  });
  const doc = win.document;
  doc.title = "Start";
  let visibility: "visible" | "hidden" = "visible";
  Object.defineProperty(doc, "hidden", {
    configurable: true,
    get: () => visibility == "hidden",
  });
  Object.defineProperty(doc, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  Object.defineProperty(doc, "readyState", {
    configurable: true,
    get: () => readyState,
  });
  let readyState = opts.readyState ?? "complete";
  const script = doc.createElement("script");
  script.src = "https://collector.test/script.js?siteId=site_test";
  Object.defineProperty(doc, "currentScript", {
    configurable: true,
    get: () => script,
  });
  Object.defineProperty(win.navigator, "doNotTrack", {
    configurable: true,
    value: opts.doNotTrack ?? null,
  });

  const sent: Sent[] = [];
  const pendingBeacons: Promise<void>[] = [];
  let calls = 0;
  const fetch = vi.fn(async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    expectUrl(url);
    sent.push({ via: "fetch", body: JSON.parse(init.body as string), init });
    const call = calls++;
    const status = await (opts.status ?? (() => 204))(call);
    if (status < 0) throw new TypeError("network");
    return opts.respond?.(status, call) ?? new Response(null, { status });
  });
  const sendBeacon = vi.fn((url: string, data: Blob | string) => {
    expectUrl(url);
    if (opts.beacon === false) return false;
    // Reserve the slot now so `sent` keeps the real send order.
    const entry = { via: "beacon" } as Sent;
    sent.push(entry);
    pendingBeacons.push(
      (typeof data === "string" ? Promise.resolve(data) : data.text()).then(
        (text) => {
          entry.body = JSON.parse(text);
        },
      ),
    );
    return true;
  });
  Object.defineProperty(win.navigator, "sendBeacon", {
    configurable: true,
    value: sendBeacon,
  });

  const store = new Map(Object.entries(opts.storage ?? {}));
  const localStorage = {
    getItem: vi.fn((key: string) => {
      if (opts.storageThrows) throw new Error("denied");
      return store.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string) => {
      if (opts.storageThrows) throw new Error("denied");
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      if (opts.storageThrows) throw new Error("denied");
      store.delete(key);
    }),
  };

  const session = opts.session ?? new Map<string, string>();
  const denied = <T>(run: () => T) => {
    if (opts.storageThrows) throw new Error("denied");
    return run();
  };
  const sessionStorage = {
    getItem: (key: string) => denied(() => session.get(key) ?? null),
    setItem: (key: string, value: string) =>
      denied(() => void session.set(key, value)),
    removeItem: (key: string) => denied(() => void session.delete(key)),
  };

  const observers: Array<{ type: string; emit: (entries: object[]) => void }> =
    [];
  // Real observers stamp entryType; one observer may watch several types.
  class FakeObserver {
    constructor(private readonly callback: (list: unknown) => void) {}
    observe(init: { type: string }) {
      if (opts.performance === "unsupported") throw new TypeError("type");
      const entryType = init.type;
      observers.push({
        type: entryType,
        emit: (entries) =>
          this.callback({
            getEntries: () => entries.map((entry) => ({ entryType, ...entry })),
          }),
      });
    }
    takeRecords() {
      return [];
    }
    disconnect() {}
  }
  const performance = {
    now: opts.monotonicNow ?? opts.sampleClock ?? (() => win.performance.now()),
    getEntriesByType: () =>
      opts.performance && opts.performance !== "supported"
        ? []
        : [
            {
              responseStart: 120.5,
              name: opts.url ?? "https://example.com/start?x=1#top",
              responseStatus: opts.navigationStatus,
            },
          ],
  };

  const listeners = { window: [] as string[], document: [] as string[] };
  const addWindow = win.addEventListener.bind(win);
  const winAdd = (type: string, ...rest: unknown[]) => {
    listeners.window.push(type);
    return (addWindow as (...args: unknown[]) => void)(type, ...rest);
  };
  const addDocument = doc.addEventListener.bind(doc);
  doc.addEventListener = ((type: string, ...rest: unknown[]) => {
    listeners.document.push(type);
    return (addDocument as (...args: unknown[]) => void)(type, ...rest);
  }) as typeof doc.addEventListener;

  if (opts.options) {
    (win as unknown as Record<string, unknown>).insightflareOptions =
      opts.options;
  }
  opts.before?.(win);

  const config = { ...defaultConfig(features), ...opts.config };
  const assembled = assembleTracker(TRACKER_FRAGMENTS, features, config);
  const code = opts.rewriteScript?.(assembled) ?? assembled;
  const globals: Record<string, unknown> = {
    window: win,
    document: doc,
    Element: win.Element,
    IntersectionObserver: win.IntersectionObserver,
    MutationObserver: win.MutationObserver,
    location: win.location,
    history: win.history,
    navigator: win.navigator,
    screen: { width: 1440, height: 900 },
    addEventListener: winAdd,
    localStorage,
    sessionStorage,
    fetch,
    PerformanceObserver:
      opts.performance === "missing" ? undefined : FakeObserver,
    performance,
  };
  const run = () =>
    new Function(...Object.keys(globals), code)(...Object.values(globals));
  run();

  const api = () =>
    (win as unknown as { insightflare: Record<string, any> }).insightflare;

  return {
    win,
    doc,
    code,
    api,
    run,
    sent,
    fetch,
    sendBeacon,
    store,
    localStorage,
    listeners,
    observers,
    /** all records delivered so far (after beacon bodies resolved) */
    async records() {
      await Promise.all(pendingBeacons);
      await flushMicrotasks();
      return sent.flatMap((entry) => entry.body.records);
    },
    async settle() {
      await Promise.all(pendingBeacons);
      await flushMicrotasks();
    },
    hide() {
      visibility = "hidden";
      doc.dispatchEvent(new win.Event("visibilitychange", { bubbles: true }));
    },
    show() {
      visibility = "visible";
      doc.dispatchEvent(new win.Event("visibilitychange", { bubbles: true }));
    },
    pagehide() {
      win.dispatchEvent(new win.Event("pagehide"));
    },
    pageshow(persisted: boolean) {
      const event = new win.Event("pageshow");
      Object.defineProperty(event, "persisted", { value: persisted });
      win.dispatchEvent(event);
    },
    domReady() {
      readyState = "complete";
      doc.dispatchEvent(new win.Event("DOMContentLoaded"));
    },
  };
}

function expectUrl(url: string) {
  if (url !== "https://collector.test/submit") {
    throw new Error(`unexpected endpoint ${url}`);
  }
}

export async function flushMicrotasks() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

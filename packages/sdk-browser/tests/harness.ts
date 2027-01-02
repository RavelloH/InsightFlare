// Runs the real assembled tracker (same fragments and assembler as the
// Worker) inside a fresh happy-dom Window per test, with network, storage
// and performance APIs replaced by inspectable fakes.
import { Window } from "happy-dom";
import { expect, vi } from "vitest";

import { assembleTracker } from "../src/assemble";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { readPlugins } from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import { planTrackerBuild } from "@insightflare/sdk-config/settings";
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
  performanceEntryTypes?: string[];
  interactionCount?: () => number;
  activationStart?: () => number;
  navigationStatus?: number;
  readyState?: "loading" | "complete";
  hidden?: boolean;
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

// Freeze the deployed feature set so newer plugins do not expand the matrix.
export const LEGACY_FEATURES = [
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
  "outbound",
  "debug",
  "deferred",
  "queue",
  "notFound",
] as const satisfies readonly TrackerFeature[];

export function* legacyCombinations(start = 0, step = 1) {
  const count = 2 ** LEGACY_FEATURES.length;
  for (let mask = start; mask < count; mask += step) {
    yield LEGACY_FEATURES.filter(
      (_, index) => Math.floor(mask / 2 ** index) % 2 === 1,
    );
  }
}

export async function checkLegacyPageCycles(parity: 0 | 1) {
  for (const features of legacyCombinations(parity, 2)) {
    const t = load(features);
    try {
      const api = t.api();
      expect(api.version).toBe("7");
      api.identify("u");
      api.track("e", { a: 1 });
      api.page();
      api.setGlobalProperties({ g: 1 });
      api.trackOnce("o");
      t.win.history.pushState({}, "", "/x");
      t.hide();
      t.show();
      api.setMode("pending");
      api.setMode("active");
      api.flush();
      t.pagehide();
      t.pageshow(true);
      api.reset();
      api.setMode("disabled");
      await vi.runAllTimersAsync();
      const records = await t.records();
      expect(records.length, `[${features}]`).toBeGreaterThan(0);
    } finally {
      await t.close();
    }
  }
}

const plugins = readPlugins({});

// Mock resets can then release the implementation's references to the page.
const stub = <Fn extends (...args: never[]) => unknown>(implementation: Fn) =>
  vi.fn<Fn>().mockImplementation(implementation);

/** The defaults of each plugin, or something to work with if it has none. */
export function defaultConfig(
  features: readonly TrackerFeature[],
): RuntimeConfig {
  const selected = {
    ...Object.fromEntries(
      features.map((feature) => [feature, plugins[feature].config]),
    ),
    ...(features.includes("notFound")
      ? { notFound: { paths: ["/missing"] } }
      : {}),
    ...(features.includes("queue")
      ? { queue: { batch: 10, waitMs: 1000, retries: 2, max: 50 } }
      : {}),
    ...(features.includes("deferred")
      ? { deferred: { max: 5, ttlSeconds: 60 } }
      : {}),
  } as unknown as TrackerFeatureSettings;
  const { config } = planTrackerBuild({
    siteId: BASE_CONFIG.site,
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: true,
    },
    features: selected,
    euMode: false,
    sessionWindowMs: BASE_CONFIG.window,
  });
  return config;
}

export function load(
  features: readonly TrackerFeature[],
  opts: LoadOptions = {},
) {
  const win = new Window({
    url: opts.url ?? "https://example.com/start?x=1#top",
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableIframePageLoading: true,
    },
  });
  const doc = win.document;
  doc.title = "Start";
  let visibility: "visible" | "hidden" = opts.hidden ? "hidden" : "visible";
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
  const fetch = stub(async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    expectUrl(url);
    sent.push({ via: "fetch", body: JSON.parse(init.body as string), init });
    const call = calls++;
    const status = await (opts.status ?? (() => 204))(call);
    if (status < 0) throw new TypeError("network");
    return opts.respond?.(status, call) ?? new Response(null, { status });
  });
  const sendBeacon = stub((url: string, data: Blob | string) => {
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
    getItem: stub((key: string) => {
      if (opts.storageThrows) throw new Error("denied");
      return store.get(key) ?? null;
    }),
    setItem: stub((key: string, value: string) => {
      if (opts.storageThrows) throw new Error("denied");
      store.set(key, value);
    }),
    removeItem: stub((key: string) => {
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
  const monotonicNow =
    opts.monotonicNow ??
    opts.sampleClock ??
    (() => win.performance.now() + (features.includes("vitals") ? 10_000 : 0));
  // Real observers stamp entryType; one observer may watch several types.
  class FakeObserver {
    static supportedEntryTypes =
      opts.performance === "unsupported"
        ? []
        : (opts.performanceEntryTypes ?? [
            "paint",
            "largest-contentful-paint",
            "layout-shift",
            "event",
            "first-input",
          ]);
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
    now: monotonicNow,
    get interactionCount() {
      return opts.interactionCount?.();
    },
    getEntriesByType: () =>
      opts.performance && opts.performance !== "supported"
        ? []
        : [
            {
              responseStart: 120.5,
              activationStart: opts.activationStart?.(),
              name: opts.url ?? "https://example.com/start?x=1#top",
              responseStatus: opts.navigationStatus,
            },
          ],
  };

  const listeners = { window: [] as string[], document: [] as string[] };
  function timedEvent(type: string, bubbles = false) {
    const event = new win.Event(type, { bubbles });
    Object.defineProperty(event, "timeStamp", { value: monotonicNow() });
    return event;
  }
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
      doc.dispatchEvent(timedEvent("visibilitychange", true));
    },
    show() {
      visibility = "visible";
      doc.dispatchEvent(timedEvent("visibilitychange", true));
    },
    pagehide() {
      win.dispatchEvent(timedEvent("pagehide"));
    },
    pageshow(persisted: boolean) {
      const event = new win.Event("pageshow");
      Object.defineProperty(event, "persisted", { value: persisted });
      win.dispatchEvent(event);
    },
    domReady() {
      readyState = "complete";
      doc.dispatchEvent(new win.Event("DOMContentLoaded", { bubbles: true }));
    },
    async close() {
      await win.happyDOM.close();
      fetch.mockReset();
      sendBeacon.mockReset();
      for (const call of Object.values(localStorage)) call.mockReset();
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

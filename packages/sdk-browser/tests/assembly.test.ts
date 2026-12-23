import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assembleTracker,
  scriptJson,
  TrackerAssemblyFailure,
  trackerFragmentKeys,
  trackerModules,
} from "../src/assemble";
import {
  TRACKER_FEATURE_DEPENDENCIES,
  TRACKER_FEATURES,
  TRACKER_MODULES,
} from "@insightflare/sdk-config/plugins";
import type {
  TrackerFeature,
  TrackerModule,
} from "@insightflare/sdk-config/plugins";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { TRACKER_FRAGMENT_BYTES } from "../src/plugin-sizes.generated";
import { BASE_CONFIG, defaultConfig, load } from "./harness";

// Preserve all deployed combinations without making the gate exponential
// in future features. This list is intentionally frozen, not a prefix slice.
const LEGACY_FEATURES = [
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

function* combinations(): Generator<TrackerFeature[]> {
  const n = 2 ** LEGACY_FEATURES.length;
  for (let mask = 0; mask < n; mask += 1) {
    yield LEGACY_FEATURES.filter(
      (_, index) => Math.floor(mask / 2 ** index) % 2 === 1,
    );
  }
}

function* expandedCases<T>(features: readonly T[]): Generator<readonly T[]> {
  yield [];
  yield features;
  for (const [i, feature] of features.entries()) {
    yield [feature];
    yield features.filter((_, index) => index !== i);
    for (const peer of features.slice(i + 1)) yield [feature, peer];
  }
  // Repeatable varied densities, not a bit mask truncated at 32 features.
  let state = 0x869f6b31;
  for (let sample = 0; sample < 64; sample++) {
    const threshold = 1 + (sample % 15);
    yield features.filter(() => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state >>> 28 < threshold;
    });
  }
}

/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR */
const SEPARATORS = String.fromCharCode(0x2028, 0x2029);

describe("assembly", () => {
  it("reports the size of exactly the fragments it ships", () => {
    for (const features of expandedCases(TRACKER_FEATURES)) {
      const config = defaultConfig([...features]);
      const keys = trackerFragmentKeys(features, config);
      const code = keys.map((key) => TRACKER_FRAGMENTS[key]).join("");
      expect(assembleTracker(TRACKER_FRAGMENTS, features, config)).toContain(
        code,
      );
      expect(
        keys.reduce((sum, key) => sum + TRACKER_FRAGMENT_BYTES[key], 0),
      ).toBe(new TextEncoder().encode(code).length);
    }
  });

  it("ships only the selected fragments and their shared code, in order", () => {
    for (const features of combinations()) {
      const config = defaultConfig(features);
      const expected = [
        features.includes("notFound")
          ? TRACKER_FRAGMENTS.kernel
          : TRACKER_FRAGMENTS.kernelPlain,
        ...(features.some((f) => ["lifecycle", "vitals", "queue"].includes(f))
          ? [TRACKER_FRAGMENTS.hide]
          : []),
        ...(features.some((f) => f === "click" || f === "form")
          ? [TRACKER_FRAGMENTS.delegate]
          : []),
        ...(features.some((f) =>
          [
            "lifecycle",
            "click",
            "form",
            "outbound",
            "formInteraction",
            "clipboard",
          ].includes(f),
        )
          ? [TRACKER_FRAGMENTS.listen]
          : []),
        ...(features.includes("notFound")
          ? [TRACKER_FRAGMENTS.observation]
          : []),
        ...features.map((name) => TRACKER_FRAGMENTS[name]),
        TRACKER_FRAGMENTS.boot,
      ];
      for (const respectPrivacySignals of [false, true]) {
        const site = { ...config, respectPrivacySignals };
        const fragments = respectPrivacySignals
          ? [
              expected[0],
              TRACKER_FRAGMENTS.privacySignals,
              ...expected.slice(1),
            ]
          : expected;
        const payload: Partial<typeof site> = { ...site };
        delete payload.respectPrivacySignals;
        if (!features.includes("lifecycle")) delete payload.window;
        if (!features.includes("vitals")) delete payload.vitals;
        if (!features.includes("notFound")) delete payload.notFound;
        if (!features.includes("debug")) delete payload.features;
        const code = assembleTracker(TRACKER_FRAGMENTS, features, site);
        expect(code, `${features} (respected=${respectPrivacySignals})`).toBe(
          `(cfg=>{${fragments.join("")}})(${scriptJson(payload)});\n`,
        );
        expect(() => new Function(code)).not.toThrow();
      }
    }
  }, 30_000);

  it("checks the expanded dependency closure and pruning without a feature-count limit", () => {
    const features = [...TRACKER_FEATURES];
    const order = [...TRACKER_MODULES];
    expect(new Set(order).size).toBe(order.length);
    for (const feature of features) {
      for (const dependency of TRACKER_FEATURE_DEPENDENCIES[feature]) {
        expect(order.indexOf(dependency), dependency).toBeGreaterThanOrEqual(0);
        expect(order.indexOf(dependency), feature).toBeLessThan(
          order.indexOf(feature),
        );
      }
    }
    const cases = [...expandedCases(features)];
    expect(cases).toHaveLength(
      2 +
        2 * features.length +
        (features.length * (features.length - 1)) / 2 +
        64,
    );
    for (const selection of cases) {
      for (const respectSignals of [true, false]) {
        // Independent fixed-point traversal; the production assembler scans
        // feature order in reverse. Compare the complete admitted module set.
        const closure = new Set<TrackerModule>([
          "kernel",
          "boot",
          ...selection,
        ]);
        if (respectSignals) closure.add("privacySignals");
        let previous = -1;
        while (previous !== closure.size) {
          previous = closure.size;
          for (const feature of features) {
            if (!closure.has(feature)) continue;
            for (const child of TRACKER_FEATURE_DEPENDENCIES[feature])
              closure.add(child);
          }
        }
        const actual = trackerModules([...selection].reverse(), respectSignals);
        expect(actual, `${selection} (respected=${respectSignals})`).toEqual(
          order.filter((module) => closure.has(module)),
        );
      }
    }
  });

  it("exercises all high-index singles and pairs above a 32-bit count", () => {
    const catalog = Array.from({ length: 38 }, (_, index) => index);
    const cases = [...expandedCases(catalog)];
    expect(cases).toContainEqual([35, 37]);
    expect(cases).toContainEqual([37]);
    expect(cases).toContainEqual(catalog.filter((value) => value !== 37));
    expect(cases).toHaveLength(845);
    expect([...combinations()]).toHaveLength(8192);
  });

  it("the minimal SDK registers no listeners, timers or storage access", () => {
    const code = assembleTracker(TRACKER_FRAGMENTS, [], BASE_CONFIG);
    for (const token of [
      "addEventListener",
      "setTimeout",
      "localStorage",
      "sendBeacon",
      "Observer",
    ]) {
      expect(code).not.toContain(token);
    }
  });

  it("ignores both privacy signals only when the site turned them off", async () => {
    const t = load([], {
      config: { respectPrivacySignals: false },
      doNotTrack: "1",
      before: (w) =>
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          value: true,
        }),
    });
    expect(t.code).not.toContain("setAnalyticsConsent");
    expect(t.code).not.toContain("doNotTrack");
    expect(t.code).not.toContain("globalPrivacyControl");
    t.api().track("ordinary");
    expect((await t.records()).map(({ name }) => name)).toEqual(["ordinary"]);
  });

  it("rereads opted-in DNT at the existing capture checkpoint", async () => {
    let active = false;
    const t = load([], {
      config: { respectPrivacySignals: true },
      before: (w) =>
        Object.defineProperty(w.navigator, "doNotTrack", {
          get: () => (active ? "1" : null),
        }),
    });
    t.api().track("before");
    active = true;
    expect(t.api().track("during")).toBe(false);
    active = false;
    t.api().track("after");
    expect((await t.records()).map(({ name }) => name)).toEqual([
      "before",
      "after",
    ]);
  });

  it("ships the privacy probe unless the site explicitly turned it off", async () => {
    const assemble = (respectPrivacySignals?: boolean) =>
      assembleTracker(TRACKER_FRAGMENTS, [], {
        ...BASE_CONFIG,
        respectPrivacySignals,
      });
    for (const signal of ["doNotTrack", "globalPrivacyControl"]) {
      expect(assemble(false)).not.toContain(signal);
      expect(assemble(true)).toContain(signal);
      // A missing setting must never read as permission to ignore a signal.
      expect(assemble(undefined)).toContain(signal);
    }
    const t = load([], {
      config: { respectPrivacySignals: true },
      doNotTrack: " YES ",
      options: { mode: "active" },
    });
    try {
      t.api().setMode("active");
      expect(t.api().getMode()).toBe("disabled");
      t.api().track("ignored");
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });

  it("orders shared modules before their consumers, deduplicated", () => {
    expect(
      trackerModules(["queue", "lifecycle", "vitals", "form", "click"]),
    ).toEqual([
      "kernel",
      "hide",
      "delegate",
      "listen",
      "lifecycle",
      "vitals",
      "click",
      "form",
      "queue",
      "boot",
    ]);
    expect(trackerModules([])).toEqual(["kernel", "boot"]);
  });

  it("omits private configuration only for absent consumers", () => {
    const config = {
      ...BASE_CONFIG,
      policy: "fixture-policy",
      vitals: 25,
    };
    const payload = (features: TrackerFeature[]) => {
      const script = assembleTracker(TRACKER_FRAGMENTS, features, config);
      return JSON.parse(script.slice(script.lastIndexOf("})(") + 3, -3));
    };
    expect(payload([])).toEqual({
      site: config.site,
      token: config.token,
      query: config.query,
      hash: config.hash,
      policy: config.policy,
    });
    expect(payload(["spa", "vitals"])).toMatchObject({ vitals: 25 });
    expect(payload(["spa", "vitals"])).not.toHaveProperty("window");
    expect(payload(["lifecycle", "debug"])).toMatchObject({
      window: config.window,
    });
    expect(payload(["lifecycle", "debug"])).not.toHaveProperty("features");
  });

  it("keeps public, wire and custom keys after fragment minification", async () => {
    const t = load([]);
    try {
      const api = t.api();
      expect(api.siteId).toBe(BASE_CONFIG.site);
      api.track("checkout", { custom_: "preserved" });
      expect(await t.records()).toEqual([
        expect.objectContaining({
          kind: "event",
          recordId: expect.any(String),
          occurredAt: expect.any(Number),
          context: expect.any(Object),
          name: "checkout",
          properties: { custom_: "preserved" },
        }),
      ]);
    } finally {
      t.win.close();
    }
  });

  it("is deterministic", () => {
    const features: TrackerFeature[] = ["pageview", "queue"];
    const config = defaultConfig(features);
    expect(assembleTracker(TRACKER_FRAGMENTS, features, config)).toBe(
      assembleTracker(TRACKER_FRAGMENTS, [...features], { ...config }),
    );
  });

  it("rejects illegal selections and inconsistent configuration", () => {
    const fail = (features: string[], config: object) => {
      try {
        assembleTracker(
          TRACKER_FRAGMENTS,
          features as TrackerFeature[],
          config as never,
        );
      } catch (error) {
        expect(error).toBeInstanceOf(TrackerAssemblyFailure);
        return (error as TrackerAssemblyFailure).code;
      }
      return "ok";
    };
    expect(fail(["plugin-from-the-internet"], BASE_CONFIG)).toBe(
      "unknown_feature",
    );
    expect(fail(["fileDownloads"], BASE_CONFIG)).toBe(
      "file_downloads_config_mismatch",
    );
    expect(fail(["queue"], BASE_CONFIG)).toBe("queue_config_mismatch");
    expect(fail([], defaultConfig(["queue"]))).toBe("queue_config_mismatch");
    expect(fail(["deferred"], BASE_CONFIG)).toBe("deferred_config_mismatch");
    for (const window of [0, Infinity, NaN]) {
      expect(fail([], { ...BASE_CONFIG, window })).toBe("invalid_config");
    }
    expect(
      fail(["pageview"], BASE_CONFIG) === "ok" &&
        (() => {
          try {
            assembleTracker({ kernel: "" }, ["pageview"], BASE_CONFIG);
          } catch (error) {
            return (error as TrackerAssemblyFailure).code;
          }
        })(),
    ).toBe("missing_fragment");
  });

  it("embeds configuration as inert, script-safe JSON", () => {
    const hostile =
      "</script><script>alert(1)</script>" + SEPARATORS + "\"'`${x}";
    const code = assembleTracker(TRACKER_FRAGMENTS, [], {
      ...BASE_CONFIG,
      site: hostile,
      token: hostile,
    });
    expect(code).not.toContain("</script>");
    expect(code).not.toMatch(new RegExp(`[${SEPARATORS}]`));
    const tail = code.slice(code.lastIndexOf("})(") + 3, -3);
    expect(JSON.parse(tail)).toMatchObject({ site: hostile });
    expect(scriptJson({ a: "<&>" })).toBe('{"a":"\\u003c\\u0026\\u003e"}');
  });
});

describe("every legacy legal combination runs", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => vi.useRealTimers());

  it("installs, exposes the API and survives a full page cycle", async () => {
    for (const features of combinations()) {
      const t = load(features);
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
      t.win.close();
    }
  }, 120_000);
});

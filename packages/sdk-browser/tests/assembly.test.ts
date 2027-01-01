import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import {
  assembleTracker,
  dependenciesOf,
  scriptJson,
  TrackerAssemblyFailure,
  trackerModules,
} from "../src/assemble";
import {
  TRACKER_FEATURES,
  TRACKER_MODULES,
} from "@insightflare/sdk-config/plugins";
import type {
  TrackerFeature,
  TrackerModule,
} from "@insightflare/sdk-config/plugins";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import {
  BASE_CONFIG,
  checkLegacyPageCycles,
  defaultConfig,
  legacyCombinations,
  LEGACY_FEATURES,
  load,
} from "./harness";

const LEGACY_NAMES: ReadonlySet<string> = new Set(LEGACY_FEATURES);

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
  it("ships only the selected fragments and their shared code, in order", () => {
    for (const features of legacyCombinations()) {
      const config = defaultConfig(features);
      for (const respectPrivacySignals of [false, true]) {
        const site = { ...config, respectPrivacySignals };
        const modules = trackerModules(
          features,
          respectPrivacySignals,
          false,
          true,
        );
        expect(modules.filter((name) => LEGACY_NAMES.has(name))).toEqual(
          features,
        );
        const payload = {
          site: site.site,
          query: true,
          hash: true,
          ...(features.includes("lifecycle") ? { window: site.window } : {}),
          ...Object.fromEntries(
            features.map((name) => [name, site[name as keyof typeof site]]),
          ),
        };
        const debugged =
          features.includes("vitals") && features.includes("debug");
        const code = assembleTracker(TRACKER_FRAGMENTS, features, site);
        expect(code, `${features} (respected=${respectPrivacySignals})`).toBe(
          `(cfg=>{${modules
            .map(
              (name) =>
                TRACKER_FRAGMENTS[
                  name === "vitals" && debugged ? "vitalsDebug" : name
                ],
            )
            .join("")}})(${scriptJson(payload)});\n`,
        );
        // The others run in full below.
        if (!respectPrivacySignals)
          expect(() => new Function(code)).not.toThrow();
      }
    }
  }, 30_000);

  it("checks the expanded dependency closure and pruning without a feature-count limit", () => {
    const features = [...TRACKER_FEATURES];
    const order = [...TRACKER_MODULES];
    expect(new Set(order).size).toBe(order.length);
    for (const feature of features) {
      for (const dependency of dependenciesOf(feature)) {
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
          for (const name of closure) {
            for (const child of dependenciesOf(name)) closure.add(child);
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
    expect([...legacyCombinations()]).toHaveLength(8192);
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
      vitals: 25,
    };
    const payload = (features: TrackerFeature[]) => {
      const script = assembleTracker(TRACKER_FRAGMENTS, features, config);
      return JSON.parse(script.slice(script.lastIndexOf("})(") + 3, -3));
    };
    expect(payload([])).toEqual({
      site: config.site,
      query: config.query,
      hash: config.hash,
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
    expect(fail(["fileDownloads"], BASE_CONFIG)).toBe("missing_config");
    expect(fail(["queue"], BASE_CONFIG)).toBe("missing_config");
    expect(fail(["deferred"], BASE_CONFIG)).toBe("missing_config");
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
    });
    expect(code).not.toContain("</script>");
    expect(code).not.toMatch(new RegExp(`[${SEPARATORS}]`));
    const tail = code.slice(code.lastIndexOf("})(") + 3, -3);
    expect(JSON.parse(tail)).toMatchObject({ site: hostile });
    expect(scriptJson({ a: "<&>" })).toBe('{"a":"\\u003c\\u0026\\u003e"}');
  });

  it("prunes unused shared sub-fragments and keeps contactLinks on kernelUrlHook", () => {
    const contactModules = trackerModules(["contactLinks"], true);
    expect(contactModules).not.toContain("targets");
    expect(contactModules).not.toContain("elementsText");
    expect(contactModules).not.toContain("privacyText");
    expect(contactModules).not.toContain("privacyUrl");
    expect(contactModules).not.toContain("privacyPath");
    expect(contactModules).not.toContain("privacyQuery");
    expect(contactModules).toContain("elementsCore");
    expect(contactModules).toContain("elementsName");
    expect(contactModules).toContain("privacyIdentifier");

    const contactHookCode = assembleTracker(
      TRACKER_FRAGMENTS,
      ["contactLinks"],
      {
        ...defaultConfig(["contactLinks"]),
        allowPageUrlHook: true,
      },
    );
    expect(contactHookCode).toContain(TRACKER_FRAGMENTS.kernelUrlHook);
    expect(contactHookCode).not.toContain(TRACKER_FRAGMENTS.kernelUrlTargets);

    const customDomModules = trackerModules(["customDom"], true);
    expect(customDomModules).toContain("externalMap");
    expect(customDomModules).toContain("privacyText");
    expect(customDomModules).toContain("privacyPersonal");
    expect(customDomModules).not.toContain("externalAuto");
    expect(customDomModules).not.toContain("privacyQuery");
    expect(customDomModules).not.toContain("privacyIdentifier");
    expect(customDomModules).not.toContain("privacyUrl");
    expect(customDomModules).not.toContain("privacyPath");

    const outboundModules = trackerModules(["outbound"], true);
    expect(outboundModules).toContain("linkTarget");
    expect(outboundModules).not.toContain("targets");
    expect(outboundModules).not.toContain("samePage");
    expect(outboundModules).toContain("elementsText");
    expect(outboundModules).not.toContain("elementsName");
    expect(outboundModules).not.toContain("privacyIdentifier");

    const fileSelectionModules = trackerModules(["fileSelection"], true);
    expect(fileSelectionModules).toContain("forms");
    expect(fileSelectionModules).toContain("listen");
    expect(fileSelectionModules).toContain("record");
    expect(fileSelectionModules).not.toContain("formTrack");
    expect(fileSelectionModules).not.toContain("leave");
    expect(fileSelectionModules).not.toContain("hide");
  });

  it("keeps partial plugin bundles and fullSdk within incremental raw and gzip size ceilings", () => {
    const default8: TrackerFeature[] = [
      "visitor",
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "vitals",
      "click",
      "form",
    ];
    const measure = (
      features: readonly TrackerFeature[],
      extra: Partial<typeof BASE_CONFIG> = {},
    ) => {
      const code = assembleTracker(TRACKER_FRAGMENTS, features, {
        ...defaultConfig(features),
        ...extra,
      });
      return {
        raw: Buffer.byteLength(code),
        gzip: gzipSync(code, { level: 9 }).length,
      };
    };
    const base = measure(default8);
    const baseHook = measure(default8, { allowPageUrlHook: true });
    const measureDelta = (
      features: readonly TrackerFeature[],
      extra: Partial<typeof BASE_CONFIG> = {},
    ) => {
      const total = measure(features, extra);
      const ref = extra.allowPageUrlHook ? baseHook : base;
      return {
        raw: total.raw - ref.raw,
        gzip: total.gzip - ref.gzip,
      };
    };

    // Ceilings guard against re-coupling split privacy, external, or elements
    // sub-fragments or re-introducing unused linkActivation -> targets edges,
    // measured relative to default8 so unrelated kernel/vitals updates do not
    // cause false positives.
    const customDom = measureDelta([...default8, "customDom"]);
    expect(customDom.raw).toBeLessThanOrEqual(2_100);
    expect(customDom.gzip).toBeLessThanOrEqual(950);

    const contactLinksHook = measureDelta([...default8, "contactLinks"], {
      allowPageUrlHook: true,
    });
    expect(contactLinksHook.raw).toBeLessThanOrEqual(3_300);
    expect(contactLinksHook.gzip).toBeLessThanOrEqual(1_550);

    const commerce = measureDelta([...default8, "commerce"]);
    expect(commerce.raw).toBeLessThanOrEqual(3_650);
    expect(commerce.gzip).toBeLessThanOrEqual(1_600);

    const printTracking = measureDelta([...default8, "printTracking"]);
    expect(printTracking.raw).toBeLessThanOrEqual(1_700);
    expect(printTracking.gzip).toBeLessThanOrEqual(820);

    const fileSelection = measureDelta([...default8, "fileSelection"]);
    expect(fileSelection.raw).toBeLessThanOrEqual(3_950);
    expect(fileSelection.gzip).toBeLessThanOrEqual(1_850);

    const fullSdk = measureDelta([...TRACKER_FEATURES]);
    expect(fullSdk.raw).toBeLessThanOrEqual(39_000);
    expect(fullSdk.gzip).toBeLessThanOrEqual(16_000);
  });
});

it("installs, exposes the API and survives a full page cycle (even masks)", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await checkLegacyPageCycles(0);
  } finally {
    vi.useRealTimers();
  }
}, 120_000);

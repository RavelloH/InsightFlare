import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assembleTracker,
  scriptJson,
  TrackerAssemblyFailure,
  trackerModules,
} from "../../next/assemble";
import { TRACKER_FEATURES, type TrackerFeature } from "../../next/config";
import { TRACKER_FRAGMENTS } from "../../next/fragments.generated";
import { BASE_CONFIG, defaultConfig, load } from "./harness";

function* combinations(): Generator<TrackerFeature[]> {
  for (let mask = 0; mask < 1 << TRACKER_FEATURES.length; mask += 1) {
    yield TRACKER_FEATURES.filter((_, index) => mask & (1 << index));
  }
}

/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR */
const SEPARATORS = String.fromCharCode(0x2028, 0x2029);

describe("assembly", () => {
  it("ships only the selected fragments and their shared code, in order", () => {
    for (const features of combinations()) {
      const config = defaultConfig(features);
      const expected = [
        TRACKER_FRAGMENTS.kernel,
        ...(features.some((f) => ["lifecycle", "vitals", "queue"].includes(f))
          ? [TRACKER_FRAGMENTS.hide]
          : []),
        ...(features.some((f) => f === "click" || f === "form")
          ? [TRACKER_FRAGMENTS.delegate]
          : []),
        ...(features.some((f) =>
          ["lifecycle", "click", "form", "outbound"].includes(f),
        )
          ? [TRACKER_FRAGMENTS.listen]
          : []),
        ...features.map((name) => TRACKER_FRAGMENTS[name]),
        TRACKER_FRAGMENTS.boot,
      ];
      for (const ignoreDnt of [true, false]) {
        const site = { ...config, ignoreDnt };
        const fragments = ignoreDnt
          ? expected
          : [expected[0], TRACKER_FRAGMENTS.dnt, ...expected.slice(1)];
        const payload: Partial<typeof site> = { ...site };
        delete payload.ignoreDnt;
        if (!features.includes("lifecycle")) delete payload.window;
        if (!features.includes("vitals")) delete payload.vitals;
        if (!features.includes("notFound")) delete payload.notFound;
        if (!features.includes("debug")) delete payload.features;
        const code = assembleTracker(TRACKER_FRAGMENTS, features, site);
        expect(code, `${features} (ignoreDnt=${ignoreDnt})`).toBe(
          `(cfg=>{${fragments.join("")}})(${scriptJson(payload)});\n`,
        );
        expect(() => new Function(code)).not.toThrow();
      }
    }
  }, 30_000);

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

  it("ships no browser DNT probe when configured to ignore DNT", async () => {
    const ignored = assembleTracker(TRACKER_FRAGMENTS, [], BASE_CONFIG);
    const strict = assembleTracker(TRACKER_FRAGMENTS, [], {
      ...BASE_CONFIG,
      ignoreDnt: false,
    });
    expect(ignored).not.toContain("doNotTrack");
    expect(strict).toContain("doNotTrack");
    const t = load([], {
      config: { ignoreDnt: false },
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

describe("every legal combination runs", () => {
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

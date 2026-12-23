import { describe, expect, it } from "vitest";

import { DEFAULT_CMP } from "@insightflare/sdk-config/settings";
import { assembleTracker } from "../src/assemble";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { defaultConfig, load } from "./harness";

const STORED = "__insightflare_visitor_site_test__";
const ordinary: TrackerFeature[] = [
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
];

describe("ordinary sites do not pay for observation plugins", () => {
  const assemble = (features: TrackerFeature[], config = {}) =>
    assembleTracker(TRACKER_FRAGMENTS, features, {
      ...defaultConfig(features),
      ...config,
    });

  it("ships the plain kernel until an observation plugin needs the gate", () => {
    expect(TRACKER_FRAGMENTS.kernelPlain.length).toBeLessThan(
      TRACKER_FRAGMENTS.kernel.length,
    );
    for (const features of [[], ordinary]) {
      const code = assemble(features);
      expect(code).toContain(TRACKER_FRAGMENTS.kernelPlain);
      expect(code).not.toContain("no-referrer");
    }
    const observed = assemble([...ordinary, "engagement"]);
    expect(observed).toContain(TRACKER_FRAGMENTS.kernel);
    expect(observed).not.toContain(TRACKER_FRAGMENTS.kernelPlain);
  });

  it("ships the consent-aware vitals only with the consent adapter", () => {
    expect(assemble(["vitals"])).toContain(TRACKER_FRAGMENTS.vitals);
    const consent = assemble(["vitals", "cmp"], { cmp: DEFAULT_CMP });
    expect(consent).toContain(TRACKER_FRAGMENTS.vitalsCmp);
    expect(consent).not.toContain(TRACKER_FRAGMENTS.vitals);
  });
});

it("forgets a visitor id stored by an earlier page when consent is denied", () => {
  const visit = (value?: string) => {
    const t = load(["cmp", "visitor", "pageview"], {
      config: { cmp: DEFAULT_CMP },
      storage: { [STORED]: "earlier" },
    });
    if (value) t.api().setAnalyticsConsent(DEFAULT_CMP.category, value);
    const kept = t.store.has(STORED);
    t.win.close();
    return kept;
  };
  // Undecided is not a withdrawal.
  expect(visit()).toBe(true);
  expect(visit("unknown")).toBe(true);
  expect(visit("denied")).toBe(false);
});

it("reports a PWA launch once consent is granted, and only once", async () => {
  const t = load(["cmp", "pwa"], {
    config: { cmp: DEFAULT_CMP },
    before(w) {
      Object.defineProperty(w.navigator, "standalone", { value: true });
    },
  });
  try {
    expect(await t.records()).toEqual([]);
    for (const value of ["granted", "denied", "granted"])
      t.api().setAnalyticsConsent(DEFAULT_CMP.category, value);
    expect((await t.records()).map((r) => r.name)).toEqual(["#pwa_launch"]);
  } finally {
    t.win.close();
  }
});

it("rejects a missing site search result without throwing into the page", () => {
  const t = load(["siteSearch"]);
  try {
    expect(t.api().reportSiteSearch(undefined)).toBe(false);
    expect(t.api().reportSiteSearch(null)).toBe(false);
  } finally {
    t.win.close();
  }
});

it("keeps observing elements when the URL changes within one Visit", async () => {
  let emit: () => void = () => {};
  const t = load(["pageview", "elementImpression"], {
    config: {
      elementImpression: {
        markers: [{ key: "enroll" }],
        threshold: 50,
        minVisibleMs: 100,
        maxObserved: 2,
      },
    },
    before(win) {
      win.document.body.innerHTML =
        '<b data-insightflare-impression="enroll"></b>';
      class Observer {
        els: Element[] = [];
        constructor(callback: (entries: unknown[]) => void) {
          emit = () =>
            callback(
              this.els.map((target) => ({
                target,
                isIntersecting: true,
                intersectionRatio: 1,
              })),
            );
        }
        observe(el: Element) {
          this.els.push(el);
        }
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      Object.defineProperty(win, "IntersectionObserver", {
        configurable: true,
        value: Observer,
      });
    },
  });
  try {
    await t.settle();
    t.win.history.replaceState({}, "", "/start?tab=2#details");
    emit();
    await new Promise((done) => setTimeout(done, 130));
    expect((await t.records()).map((r) => r.name ?? r.kind)).toEqual([
      "pageview",
      "#element_impression",
    ]);
  } finally {
    t.win.close();
  }
});

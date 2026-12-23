import {
  isElementClickConfig,
  isElementImpressionConfig,
  permitsElementObservation,
} from "@insightflare/sdk-config/element-observations";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
  normalizeTrackerFeatureSettings,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import {
  resolveEventName,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";
import { expect, it } from "vitest";

const click = {
  markers: [{ key: "pricing_pro", group: "plans", selector: ".pro" }],
};
const impression = {
  ...click,
  threshold: 50,
  minVisibleMs: 1000,
  maxObserved: 100,
};
const payload = {
  elementKey: "pricing_pro",
  group: "plans",
  threshold: 50,
  minVisibleMs: 1000,
  visibleRatio: 60,
};
it("does not enable missing or malformed rules, gate by gate", () => {
  const featureSettings = {
    ...DEFAULT_TRACKER_FEATURE_SETTINGS,
    elementClick: click,
    elementImpression: impression,
  };
  expect(isTrackerFeatureSettings(featureSettings)).toBe(true);
  expect(
    isTrackerFeatureSettings({ ...featureSettings, elementClick: true }),
  ).toBe(false);
  expect(
    normalizeTrackerFeatureSettings({ elementClick: { markers: ["private"] } }),
  ).not.toHaveProperty("elementClick");
  const base = {
    siteId: "site",
    collectToken: "token",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      autoTrackOutboundLinks: false,
      respectPrivacySignals: false,
      performanceSampleRate: 0,
    },
    euMode: false,
    sessionWindowMs: 60000,
  };
  for (const [a, b] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]) {
    const features = {
      ...featureSettings,
      elementClick: a ? click : (false as const),
      elementImpression: b ? impression : (false as const),
    };
    const plan = planTrackerBuild({ ...base, features, pathless404: true });
    expect(plan.features.includes("elementClick")).toBe(a);
    expect(plan.features.includes("elementImpression")).toBe(b);
    expect(
      planTrackerBuild({ ...base, features, pathless404: false }).config,
    ).not.toHaveProperty("elementClick");
  }
});
it("pins two distinct schema-checked browser-only event identities", () => {
  for (const [n, id] of [
    ["#element_click", -104],
    ["#element_impression", -105],
  ] as const) {
    expect(resolveEventName(n, "browser")).toMatchObject({
      ok: true,
      systemId: id,
    });
    expect(resolveEventName(n, "server")).toMatchObject({ ok: false });
  }
  const validate = (p: Record<string, unknown>) =>
    systemEventRegistry
      .get("#element_impression")!
      .validate(p, () => undefined);
  expect(validate(payload)).toBe(true);
  for (const p of [
    { ...payload, visibleRatio: 49 },
    { ...payload, elementKey: "x@y" },
    { ...payload, detail: "extra" },
    { ...payload, threshold: Infinity },
    { ...payload, visibleRatio: NaN },
  ])
    expect(validate(p)).toBe(false);
});
it("strictly bounds static marker rules and checks current site mappings", () => {
  expect(isElementClickConfig(click)).toBe(true);
  expect(isElementImpressionConfig(impression)).toBe(true);
  for (const d of [
    { markers: [{ key: "bad key" }] },
    { markers: [{ key: "ok", selector: "body :has(input)" }] },
    { markers: [click.markers[0], click.markers[0]] },
  ])
    expect(isElementClickConfig(d)).toBe(false);
  expect(isElementImpressionConfig({ ...impression, minVisibleMs: 20 })).toBe(
    false,
  );
  expect(
    permitsElementObservation(
      "#element_impression",
      payload,
      click,
      impression,
    ),
  ).toBe(true);
  for (const p of [
    { ...payload, group: "wrong" },
    { ...payload, elementKey: "unknown" },
    { ...payload, threshold: 70 },
  ])
    expect(
      permitsElementObservation("#element_impression", p, click, impression),
    ).toBe(false);
});

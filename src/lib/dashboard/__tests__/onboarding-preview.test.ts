import { afterEach, describe, expect, it, vi } from "vitest";

import {
  aeOnboardingPreview,
  onboardingPreview,
} from "@/lib/dashboard/onboarding-preview";

afterEach(() => vi.unstubAllEnvs());

describe("onboarding preview", () => {
  it("is disabled by default and independent of Demo mode", () => {
    vi.stubEnv("VITE_ONBOARDING_PREVIEW", "");
    vi.stubEnv("VITE_DEMO_MODE", "1");
    expect(onboardingPreview("workspace")).toBe(false);
    expect(onboardingPreview("resources")).toBe(false);
    expect(aeOnboardingPreview()).toBeNull();
  });
  it("selects one or several UI states without enabling unrelated previews", () => {
    vi.stubEnv("VITE_ONBOARDING_PREVIEW", "workspace, ae-binding");
    expect(onboardingPreview("workspace")).toBe(true);
    expect(onboardingPreview("resources")).toBe(false);
    expect(aeOnboardingPreview()).toBe("writer_not_bound");
  });
  it("supports all and explicit AE states", () => {
    vi.stubEnv("VITE_ONBOARDING_PREVIEW", "all");
    expect(onboardingPreview("workspace")).toBe(true);
    expect(onboardingPreview("resources")).toBe(true);
    expect(aeOnboardingPreview()).toBe("reader_not_configured");
    vi.stubEnv("VITE_ONBOARDING_PREVIEW", "ae-disabled");
    expect(aeOnboardingPreview()).toBe("disabled");
  });
});

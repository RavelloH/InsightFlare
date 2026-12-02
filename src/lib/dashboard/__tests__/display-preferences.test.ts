import { describe, expect, it } from "vitest";

import {
  MAP_ACCENT_RGB,
  MAP_BLOCKED_RGB,
  resolveMapColor,
} from "@/lib/dashboard/map-colors";
import {
  isColorVisionPreference,
  isContrastPreference,
  normalizeDisplayPreferences,
} from "@/lib/display-preferences";

describe("display preferences", () => {
  it("normalizes absent or invalid values without requiring a browser", () => {
    expect(normalizeDisplayPreferences()).toEqual({
      contrastPreference: "system",
      colorVisionPreference: "standard",
      adaptiveIconInversion: true,
    });
    expect(
      normalizeDisplayPreferences({
        contrastPreference: "invalid",
        colorVisionPreference: null,
      }),
    ).toEqual(normalizeDisplayPreferences());
    expect(
      normalizeDisplayPreferences({
        contrastPreference: "high",
        colorVisionPreference: "accessible",
      }),
    ).toEqual({
      contrastPreference: "high",
      colorVisionPreference: "accessible",
      adaptiveIconInversion: true,
    });
    expect(
      normalizeDisplayPreferences({ adaptiveIconInversion: false })
        .adaptiveIconInversion,
    ).toBe(false);
    expect(
      normalizeDisplayPreferences({ adaptiveIconInversion: "false" })
        .adaptiveIconInversion,
    ).toBe(true);
    expect(isContrastPreference("standard")).toBe(true);
    expect(isContrastPreference("dark")).toBe(false);
    expect(isColorVisionPreference("standard")).toBe(true);
    expect(isColorVisionPreference("high")).toBe(false);
  });
  it("keeps standard map colors and adapts recognized data roles only", () => {
    expect(resolveMapColor(MAP_ACCENT_RGB, "standard")).toBe(MAP_ACCENT_RGB);
    expect(resolveMapColor(MAP_BLOCKED_RGB, "accessible")).not.toEqual(
      MAP_BLOCKED_RGB,
    );
    expect(resolveMapColor(MAP_ACCENT_RGB, "accessible")).not.toEqual(
      MAP_ACCENT_RGB,
    );
    expect(resolveMapColor([1, 2, 3], "accessible")).toEqual([1, 2, 3]);
  });
});

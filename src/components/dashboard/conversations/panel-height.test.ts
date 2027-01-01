import { describe, expect, it } from "vitest";

import { clampPanelHeight } from "./panel-height";

describe("clampPanelHeight", () => {
  it("keeps the panel between its least height and the window", () => {
    expect(clampPanelHeight(500, 900)).toBe(500);
    expect(clampPanelHeight(10, 900)).toBe(260);
    expect(clampPanelHeight(10, 300)).toBe(188);
  });

  it("follows the window when it takes all the height", () => {
    expect(clampPanelHeight(788, 900)).toBeNull();
    expect(clampPanelHeight(Number.POSITIVE_INFINITY, 900)).toBeNull();
  });
});

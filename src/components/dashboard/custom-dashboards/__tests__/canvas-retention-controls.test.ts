import { describe, expect, it } from "vitest";

import {
  retentionEventInput,
  retentionEventKey,
} from "@/components/dashboard/custom-dashboards/canvas-retention-controls";

describe("retention event inputs", () => {
  it("stores typed names as event keys and empty boxes as any event", () => {
    expect(retentionEventKey(" signup ")).toBe("custom:signup");
    expect(retentionEventKey("system:purchase")).toBe("system:purchase");
    expect(retentionEventKey("custom:signup")).toBe("custom:signup");
    expect(retentionEventKey("  ")).toBeUndefined();
  });

  it("shows custom keys bare and keeps the system prefix", () => {
    expect(retentionEventInput("custom:signup")).toBe("signup");
    expect(retentionEventInput("system:purchase")).toBe("system:purchase");
    expect(retentionEventInput(undefined)).toBe("");
    expect(retentionEventInput("not-a-key")).toBe("");
  });
});

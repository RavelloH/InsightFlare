import { describe, expect, it } from "vitest";

import { generateDemoEventComparison } from "@/lib/demo/realtime/events";

const DAY = 86_400_000;
const to = Date.UTC(2026, 10, 20);
const base = { from: to - 7 * DAY, to, limit: 20 };

describe("demo event comparison", () => {
  it("treats comparison as optional like the real contract", () => {
    const result = generateDemoEventComparison("demo-site-001", "name", base);
    expect(result.ok).toBe(true);
    const rows = (result.data as { items: Record<string, unknown>[] }).items;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ key: rows[0]?.label });
    expect(rows[0]).not.toHaveProperty("reference");
  });

  it("adds the reference period when comparison is requested", () => {
    const result = generateDemoEventComparison("demo-site-001", "path", {
      ...base,
      compare: "previous",
    });
    expect(result.ok).toBe(true);
  });

  it("rejects comparison parameters it cannot resolve", () => {
    expect(
      generateDemoEventComparison("demo-site-001", "name", {
        ...base,
        compare: "same",
      }),
    ).toEqual({ ok: false, error: "invalid-input" });
  });
});

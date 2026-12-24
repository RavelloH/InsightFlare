import { describe, it, expect } from "vitest";
import { load } from "./harness";
import type { UiConfig } from "@insightflare/sdk-config/anchor-ui";
const uiInteraction: UiConfig = {
  components: [
    {
      key: "faq",
      type: "accordion",
      actions: ["expand", "collapse", "select"],
      options: ["billing", "other"],
      maxPerMinute: 5,
    },
  ],
};
const url = "https://example.com/private?query=bad";
describe("optional UI observations", () => {
  it("ships neither hooks, config nor native listeners when off", () => {
    const t = load([], { config: { uiInteraction } });
    try {
      expect(t.api().beginUiInteraction).toBeUndefined();
      expect(t.code).not.toContain("billing");
    } finally {
      t.win.close();
    }
  });
  it("observes only configured state changes and rejects stale callbacks and raw options", async () => {
    const t = load(["uiInteraction"], { config: { uiInteraction }, url });
    try {
      const begin = t.api().beginUiInteraction;
      expect(begin("unknown", false)).toBeUndefined();
      expect(begin("faq", "private")).toBeUndefined();
      expect(begin("faq", true)("expand", true)).toBe(false);
      expect(begin("faq", false)("expand", true, "private")).toBe(false);
      const older = begin("faq", false);
      const first = begin("faq", false);
      expect(older("expand", true)).toBe(false);
      expect(first("expand", true, "billing")).toBe(true);
      expect(first("collapse", false)).toBe(false);
      expect(begin("faq", false)("expand", true)).toBe(false);
      expect(begin("faq", true)("collapse", false)).toBe(true);
      const stale = begin("faq", false);
      t.win.history.replaceState(null, "", "/elsewhere");
      expect(stale("expand", true)).toBe(false);
      const revoked = begin("faq", "billing");
      t.api().setMode("disabled");
      t.api().setMode("active");
      expect(revoked("select", "other")).toBe(false);
      expect(begin("faq", "billing")("select", "other")).toBe(true);
      const rows = await t.records();
      expect(
        rows.map((row: { properties: unknown }) => row.properties),
      ).toEqual([
        {
          componentKey: "faq",
          componentType: "accordion",
          action: "expand",
          optionKey: "billing",
          method: "app",
        },
        {
          componentKey: "faq",
          componentType: "accordion",
          action: "collapse",
          method: "app",
        },
        {
          componentKey: "faq",
          componentType: "accordion",
          action: "select",
          optionKey: "other",
          method: "app",
        },
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/private|query|elsewhere/);
    } finally {
      t.win.close();
    }
  });
});

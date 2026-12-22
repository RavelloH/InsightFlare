import { describe, it, expect } from "vitest";
import { load } from "./harness";
const dataLayer = {
  rules: [
    {
      source: "sign_up",
      target: "signup_intent",
      fields: [
        {
          from: "method",
          to: "method",
          type: "enum",
          values: ["email", "social"],
        },
        { from: "count", to: "count", type: "count", max: 8 },
      ],
    },
  ],
  maxPerMinute: 2,
} satisfies import("@insightflare/sdk-config/data-layer").DataLayerConfig;
describe("explicit application data layer", () => {
  it("absent by default; does not replay or patch third-party arrays", () => {
    const t = load([]);
    try {
      expect(t.api().reportDataLayer).toBeUndefined();
      expect(t.code).not.toContain("reportDataLayer");
    } finally {
      t.win.close();
    }
  });
  it("only projects allowlisted own primitive data, without invoking getters or mutating input", async () => {
    const t = load(["dataLayer"], {
      config: { dataLayer },
      url: "https://example.com/private?token=private",
    });
    try {
      const bad = {
        get method() {
          throw Error("must not read accessor");
        },
        count: 99,
      };
      expect(t.api().reportDataLayer("ignored", bad)).toBe(false);
      expect(
        t.api().reportDataLayer("sign_up", {
          method: "email",
          count: 3,
          private: "omitted",
        }),
      ).toBe(true);
      expect(t.api().reportDataLayer("sign_up", bad)).toBe(true);
      expect(t.api().reportDataLayer("sign_up", {})).toBe(false);
      const rows = await t.records();
      expect(rows.map((r: { name: string }) => r.name)).toEqual([
        "signup_intent",
        "signup_intent",
      ]);
      expect(rows[0].properties).toEqual({ method: "email", count: 3 });
      expect(rows[1].properties).toEqual({});
      expect(rows[0].identity).toEqual({ kind: "standalone" });
      expect(JSON.stringify(rows)).not.toContain("private");
    } finally {
      t.win.close();
    }
  });
  it("rejects disabled, pending, DNT and GPC before reading page properties", async () => {
    const t = load(["dataLayer"], {
      config: {
        dataLayer: {
          maxPerMinute: 2,
          rules: [{ source: "signal", target: "ordinary", fields: [] }],
        },
      },
    });
    try {
      for (const mode of ["pending", "disabled"]) {
        t.api().setMode(mode);
        expect(t.api().reportDataLayer("signal", {})).toBe(false);
      }
      t.api().setMode("active");
      Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
        value: true,
      });
      expect(t.api().reportDataLayer("signal", {})).toBe(false);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
});

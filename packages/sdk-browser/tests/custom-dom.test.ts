import type { CustomDomConfig } from "@insightflare/sdk-config/custom-dom";
import { describe, it, expect } from "vitest";
import { load } from "./harness";
const customDom = {
  maxPerMinute: 2,
  rules: [
    {
      source: "if:analytics:article_bookmark",
      target: "article_bookmark",
      fields: [
        {
          from: "state",
          to: "state",
          type: "enum",
          values: ["added", "removed"],
        },
      ],
      fixed: { area: "docs" },
    },
  ],
} satisfies CustomDomConfig;
describe("explicit Custom DOM signals", () => {
  it("leaves no listener/config when omitted", () => {
    const t = load([], { config: { customDom } });
    try {
      expect(t.code).not.toContain("if:analytics:article_bookmark");
      expect(t.code).not.toContain("/__insightflare_custom_dom__");
    } finally {
      t.win.close();
    }
  });
  it("accepts only configured names, own primitive fields and fixed labels, once per event object", async () => {
    const t = load(["customDom"], { config: { customDom } });
    try {
      const name = customDom.rules[0].source,
        detail = t.win.JSON.parse(
          '{"state":"added","privateToken":"private","name":"@purchase"}',
        );
      Object.defineProperty(detail, "unused", {
        get() {
          throw Error("unlisted getter read");
        },
      });
      t.win.dispatchEvent(new t.win.CustomEvent("click", { detail }));
      t.win.dispatchEvent(
        new t.win.CustomEvent("if:analytics:other", { detail }),
      );
      const e = new t.win.CustomEvent(name, { detail });
      Object.defineProperty(e, "detail", {
        get() {
          throw Error("shadow getter called");
        },
      });
      t.win.dispatchEvent(e);
      t.win.dispatchEvent(e);
      const detail2 = t.win.JSON.parse("{}");
      Object.defineProperty(detail2, "state", {
        get() {
          throw Error("accessor called");
        },
      });
      t.win.dispatchEvent(new t.win.CustomEvent(name, { detail: detail2 }));
      t.win.dispatchEvent(new t.win.CustomEvent(name, { detail }));
      const rows = await t.records();
      expect(rows).toHaveLength(2);
      expect(rows.map((r: { properties: unknown }) => r.properties)).toEqual([
        { state: "added", area: "docs" },
        { area: "docs" },
      ]);
      expect(rows[0].name).toBe("article_bookmark");
      expect(rows[0].bridge).toBe("customDom");
      expect(rows[0].identity).toEqual({ kind: "standalone" });
      expect(JSON.stringify(rows)).not.toMatch(/privateToken|@purchase/);
    } finally {
      t.win.close();
    }
  });
  it("does not walk DOM nodes, honor inherited detail, or replay after consent", async () => {
    const t = load(["customDom"], { config: { customDom } });
    try {
      const dispatch = (detail: unknown) =>
        t.win.dispatchEvent(
          new t.win.CustomEvent(customDom.rules[0].source, { detail }),
        );
      dispatch(t.win.document.body);
      dispatch(Object.create({ state: "added" }));
      t.api().setMode("pending");
      dispatch(null);
      t.api().setMode("disabled");
      dispatch(null);
      t.api().setMode("active");
      expect(await t.records()).toEqual([]);
      Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
        value: true,
      });
      dispatch(null);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
});

import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, it, expect } from "vitest";
import { load } from "./harness";
import type {
  AnchorConfig,
  UiConfig,
} from "@insightflare/sdk-config/anchor-ui";
const anchorNavigation: AnchorConfig = {
  markers: [{ key: "configuration" }, { key: "top" }],
  allowApp: true,
  maxPerMinute: 3,
};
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
    const t = load([], { config: { anchorNavigation, uiInteraction } });
    try {
      expect(t.api().beginUiInteraction).toBeUndefined();
      expect(t.api().reportAnchorNavigation).toBeUndefined();
      expect(t.listeners.window).not.toContain("hashchange");
      expect(t.code).not.toContain("configuration");
      expect(t.code).not.toContain("billing");
    } finally {
      t.win.close();
    }
  });
  it("requires app opt-in, configured keys and live privacy", async () => {
    const t = load(["anchorNavigation"], { config: { anchorNavigation }, url });
    try {
      expect(t.api().reportAnchorNavigation("bad", "navigate")).toBe(false);
      expect(t.api().reportAnchorNavigation("configuration", "other")).toBe(
        false,
      );
      expect(t.api().reportAnchorNavigation("top", "back_to_top")).toBe(true);
      t.api().setMode("pending");
      expect(t.api().reportAnchorNavigation("top", "back_to_top")).toBe(false);
      const rows = await t.records();
      expect(rows).toHaveLength(1);
      expect(rows[0].properties).toEqual({
        anchorKey: "top",
        action: "back_to_top",
        method: "app",
      });
      expect(JSON.stringify(rows)).not.toMatch(/query|private/);
    } finally {
      t.win.close();
    }
  });
  it("only counts native links after a matching hash navigation and excludes route hashes", async () => {
    const t = load(["anchorNavigation"], { config: { anchorNavigation }, url });
    try {
      const button = t.doc.createElement("a");
      button.setAttribute("data-insightflare-anchor", "configuration");
      t.doc.body.appendChild(button);
      const trusted = (e: Event) =>
        Object.defineProperty(e, "isTrusted", { value: true });
      const navigate = (target: string) => {
        t.win.history.replaceState(null, "", target);
        t.win.dispatchEvent(trusted(new t.win.Event("hashchange")));
      };
      const click = (target: string, detail: number) => {
        button.setAttribute("href", target);
        button.dispatchEvent(
          trusted(
            new t.win.MouseEvent("click", { detail, bubbles: true, button: 0 }),
          ),
        );
      };
      click("#/private", 1);
      navigate("#/private");
      click("#chapter", 1);
      expect(await t.records()).toEqual([]);
      navigate("#wrong");
      click("#chapter", 0);
      navigate("#chapter");
      click("#chapter", 1);
      navigate("#chapter");
      const rows = await t.records();
      expect(rows).toHaveLength(1);
      expect(rows[0].properties).toEqual({
        anchorKey: "configuration",
        action: "navigate",
        method: "keyboard",
      });
      expect(JSON.stringify(rows)).not.toMatch(/#chapter|#wrong|query|private/);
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
it("reports deterministic fixture bytes for independently enabled supplemental plugins", () => {
  for (const features of [
    [],
    ["anchorNavigation"],
    ["uiInteraction"],
    ["anchorNavigation", "uiInteraction"],
  ] as const) {
    const t = load([...features], {
      config: { anchorNavigation, uiInteraction },
    });
    try {
      const b = Buffer.from(t.code);
      console.info(
        "ANCHOR_UI_BYTES",
        JSON.stringify({
          features,
          raw: b.length,
          gzip: gzipSync(b, { level: 9 }).length,
          br: brotliCompressSync(b).length,
        }),
      );
    } finally {
      t.win.close();
    }
  }
});

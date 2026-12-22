import { describe, it, expect } from "vitest";
import { load } from "./harness";

const webMcp = {
  toolKeys: ["search_docs"],
  recordErrors: false,
  maxConcurrent: 1,
  maxPerMinute: 2,
};
describe("explicit WebMCP application observation", () => {
  it("does not ship or sample implicitly", async () => {
    const t = load([]);
    try {
      expect(t.code).not.toContain("beginWebMcpCall");
      expect(t.code).not.toContain("#webmcp_call");
      expect(t.api().beginWebMcpCall).toBeUndefined();
    } finally {
      t.win.close();
    }
  });
  it("never observes modelContext, inputs, identities, URL or private hook properties", async () => {
    const t = load(["webMcp"], {
      config: { webMcp },
      url: "https://example.com/secret?token=hidden#content",
      before(win) {
        Object.defineProperty(win.document, "modelContext", {
          get() {
            throw Error("discovery forbidden");
          },
        });
      },
      options: {
        beforeSend(r: any) {
          r.properties.secret = "hidden";
          r.context.pathname = "/secret";
          return r;
        },
      },
    });
    try {
      expect(await t.records()).toEqual([]);
      expect(t.api().beginWebMcpCall("not_allowed")).toBeUndefined();
      const finish = t.api().beginWebMcpCall("search_docs");
      expect(t.api().beginWebMcpCall("search_docs")).toBeUndefined();
      expect(finish("failure", "private exception")).toBe(true);
      expect(finish("success")).toBe(false);
      const second = t.api().beginWebMcpCall("search_docs");
      expect(second("success")).toBe(true);
      expect(t.api().beginWebMcpCall("search_docs")).toBeUndefined();
      const rows = await t.records();
      expect(rows).toHaveLength(2);
      for (const [i, row] of rows.entries()) {
        expect(row.identity).toEqual({ kind: "standalone" });
        expect(row.context).toEqual({
          hostname: "example.com",
          pathname: "/__insightflare_path_withheld__",
        });
        expect(row.properties).toEqual({
          toolKey: "search_docs",
          invocation: "app_adapter",
          outcome: i ? "success" : "failure",
          durationMs: expect.any(Number),
        });
      }
    } finally {
      t.win.close();
    }
  });
  it("invalidates unfinished work across consent epochs and runtime veto", async () => {
    const t = load(["webMcp"], { config: { webMcp } });
    try {
      const f = t.api().beginWebMcpCall("search_docs");
      t.api().setMode("disabled");
      t.api().setMode("active");
      expect(f("success")).toBe(false);
      const g = t.api().beginWebMcpCall("search_docs");
      Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
        value: true,
      });
      expect(g("success")).toBe(false);
      expect(t.api().beginWebMcpCall("search_docs")).toBeUndefined();
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
  it("captures only explicit enum failures and ignores late callbacks", async () => {
    const t = load(["webMcp"], {
      config: { webMcp: { ...webMcp, recordErrors: true } },
    });
    try {
      const f = t.api().beginWebMcpCall("search_docs");
      expect(f("failure", "timeout")).toBe(true);
      expect(f("success")).toBe(false);
      const g = t.api().beginWebMcpCall("search_docs");
      expect(g("cancelled", "timeout")).toBe(true);
      const rows = await t.records();
      expect(rows[0].properties.errorCode).toBe("timeout");
      expect(rows[1].properties).not.toHaveProperty("errorCode");
    } finally {
      t.win.close();
    }
  });
});

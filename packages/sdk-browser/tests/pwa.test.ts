import { it, expect } from "vitest";
import { load } from "./harness";
it("omits all PWA hooks until selected", () => {
  const t = load([]);
  try {
    expect(t.code).not.toMatch(/reportPwa|appinstalled|pwa_launch/);
  } finally {
    t.win.close();
  }
});
it("separates shown, result, install and one standalone launch without identities or URLs", async () => {
  const t = load(["pwa"], {
    before(w) {
      Object.defineProperty(w.navigator, "standalone", { value: true });
    },
  });
  try {
    const c = t.api(),
      o = {};
    expect(c.reportPwaPrompt(o, "accepted")).toBe(false);
    expect(c.reportPwaPrompt(o, "shown")).toBe(true);
    expect(c.reportPwaPrompt(o, "shown")).toBe(false);
    expect(c.reportPwaPrompt(o, "accepted")).toBe(true);
    expect(c.reportPwaPrompt(o, "dismissed")).toBe(false);
    t.win.dispatchEvent(new t.win.Event("appinstalled"));
    expect(c.reportPwaInstalled(o)).toBe(true);
    expect(c.reportPwaInstalled({})).toBe(false);
    t.win.dispatchEvent(new t.win.Event("pageshow"));
    const rows = await t.records();
    expect(rows.map((r: any) => r.name)).toEqual([
      "#pwa_launch",
      "#pwa_install_prompt",
      "#pwa_install_prompt",
      "#pwa_install",
    ]);
    for (const r of rows) {
      expect(r.identity).toEqual({ kind: "standalone" });
      expect(r.context.pathname).toBe("/__insightflare_path_withheld__");
    }
  } finally {
    t.win.close();
  }
});
it("does not infer prompts, browser launches or replay old grant evidence", async () => {
  const t = load(["pwa"]);
  try {
    t.win.dispatchEvent(new t.win.Event("beforeinstallprompt"));
    t.win.dispatchEvent(new t.win.Event("appinstalled"));
    expect(await t.records()).toEqual([]);
    const c = t.api(),
      o = {};
    c.reportPwaPrompt(o, "shown");
    c.setMode("disabled");
    c.setMode("active");
    expect(c.reportPwaPrompt(o, "accepted")).toBe(false);
    Object.defineProperty(t.win.navigator, "globalPrivacyControl", {
      value: true,
    });
    expect(c.reportPwaInstalled({})).toBe(false);
  } finally {
    t.win.close();
  }
});

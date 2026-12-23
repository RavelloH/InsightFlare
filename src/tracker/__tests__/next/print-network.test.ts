import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
import { load } from "./harness";
type T = ReturnType<typeof load>;
const trust = (t: T, name: string) => {
  const e = new t.win.Event(name);
  Object.defineProperty(e, "isTrusted", { value: true });
  t.win.dispatchEvent(e);
};
it("omits both features and their optional graph/config independently", () => {
  const neutral = load([], {
    config: {
      printTracking: { contentKeys: ["invoice"], recordClose: true },
      networkConnectivity: { coarseHints: true, debounceMs: 100 },
    },
  });
  try {
    expect(neutral.code).not.toMatch(
      /beforeprint|#network_change|reportPrintDialog|invoice|coarseHints/,
    );
  } finally {
    neutral.win.close();
  }
});
it("merges app and browser print notifications; strips unapproved keys; never asserts success", async () => {
  const t = load(["printTracking"], {
    config: { printTracking: { contentKeys: ["invoice"], recordClose: true } },
  });
  try {
    expect(t.api().reportPrintDialog("dialog_opened", "private")).toBe(false);
    expect(t.api().reportPrintDialog("dialog_opened", "invoice")).toBe(true);
    trust(t, "beforeprint");
    trust(t, "beforeprint");
    trust(t, "afterprint");
    expect(t.api().reportPrintDialog("dialog_closed", "invoice")).toBe(false);
    trust(t, "beforeprint");
    trust(t, "afterprint");
    const rows = await t.records();
    expect(rows.map((r) => r.properties)).toEqual([
      { action: "dialog_opened", method: "app", contentKey: "invoice" },
      {
        action: "dialog_closed",
        method: "browser_event",
        contentKey: "invoice",
      },
      { action: "dialog_opened", method: "browser_event" },
      { action: "dialog_closed", method: "browser_event" },
    ]);
    for (const row of rows) {
      expect(row.identity).toEqual({ kind: "standalone" });
      expect(row.context.pathname).toBe("/__insightflare_path_withheld__");
    }
  } finally {
    t.win.close();
  }
});
it("honors the print close setting, standalone orphan close and privacy", async () => {
  const openOnly = load(["printTracking"], {
    config: { printTracking: { contentKeys: [], recordClose: false } },
  });
  const closes = load(["printTracking"], {
    config: { printTracking: { contentKeys: [], recordClose: true } },
  });
  try {
    trust(openOnly, "beforeprint");
    trust(openOnly, "afterprint");
    trust(openOnly, "beforeprint");
    trust(closes, "afterprint");
    trust(closes, "afterprint");
    Object.defineProperty(closes.win.navigator, "globalPrivacyControl", {
      value: true,
    });
    trust(closes, "beforeprint");
    expect((await openOnly.records()).map((r) => r.properties.action)).toEqual([
      "dialog_opened",
      "dialog_opened",
    ]);
    expect((await closes.records()).map((r) => r.properties.action)).toEqual([
      "dialog_closed",
    ]);
  } finally {
    openOnly.win.close();
    closes.win.close();
  }
});
it("does not infer initial or synthetic network state; cancels short flaps and sends only recovery when no queue", async () => {
  const t = load(["networkConnectivity"], {
    config: { networkConnectivity: { coarseHints: false, debounceMs: 100 } },
  });
  const set = (value: boolean) =>
    Object.defineProperty(t.win.navigator, "onLine", {
      value,
      configurable: true,
    });
  try {
    set(false);
    t.win.dispatchEvent(new t.win.Event("offline"));
    await wait(110);
    expect(await t.records()).toEqual([]);
    trust(t, "offline");
    await wait(20);
    set(true);
    trust(t, "online");
    await wait(110);
    expect(await t.records()).toEqual([]);
    set(false);
    trust(t, "offline");
    await wait(120);
    expect(await t.records()).toEqual([]);
    Object.defineProperty(t.win.navigator, "connection", {
      value: { effectiveType: "4g", saveData: true, downlink: 50, rtt: 3 },
    });
    set(true);
    trust(t, "online");
    await wait(120);
    const [row] = await t.records();
    expect(row.properties).toEqual({
      state: "online",
      previous: "offline",
      offlineDurationMs: expect.any(Number),
    });
  } finally {
    t.win.close();
  }
});
it("uses existing queue for offline events and includes only opt-in coarse hints; old consent timers are cancelled", async () => {
  const t = load(["queue", "networkConnectivity"], {
    config: {
      queue: { batch: 1, wait: 100, retries: 0, max: 10 },
      networkConnectivity: { coarseHints: true, debounceMs: 100 },
    },
  });
  const set = (value: boolean) =>
    Object.defineProperty(t.win.navigator, "onLine", {
      value,
      configurable: true,
    });
  try {
    Object.defineProperty(t.win.navigator, "connection", {
      value: {
        effectiveType: "slow-2g",
        saveData: true,
        ssid: "private",
        rtt: 3,
      },
    });
    set(false);
    trust(t, "offline");
    t.api().setMode("disabled");
    set(true);
    t.api().setMode("active");
    await wait(110);
    expect(await t.records()).toEqual([]);
    set(false);
    trust(t, "offline");
    await wait(120);
    expect((await t.records())[0].properties).toEqual({
      state: "offline",
      previous: "online",
      effectiveType: "slow_2g",
      saveData: true,
    });
  } finally {
    t.win.close();
  }
});

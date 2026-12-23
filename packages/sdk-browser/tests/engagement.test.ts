import type { Element } from "happy-dom";
import { expect, it } from "vitest";
import { load } from "./harness";
import { DEFAULT_ENGAGEMENT } from "@insightflare/sdk-config/engagement";
const settings = (extra: Partial<typeof DEFAULT_ENGAGEMENT> = {}) => ({
  engagement: { ...DEFAULT_ENGAGEMENT, ...extra },
});
function fixture(
  extra: Partial<typeof DEFAULT_ENGAGEMENT> = {},
  base: Array<"pageview" | "spa" | "lifecycle"> = ["pageview"],
) {
  let now = 0;
  const t = load([...base, "engagement"], {
    config: settings(extra),
    monotonicNow: () => now,
  });
  return {
    ...t,
    tick(value: number) {
      now = value;
    },
    signal(name = "keydown", target?: Element) {
      const e = new t.win.Event(name, { bubbles: true });
      Object.defineProperty(e, "isTrusted", { value: true });
      (target ?? t.win).dispatchEvent(e);
    },
    async observations() {
      return (await t.records()).filter((x) => x.name === "#engagement");
    },
  };
}
it("shipping no engagement adds no observation; enabled with no Visit remains inert without forcing lifecycle", async () => {
  const legacy = load(["pageview"]);
  const enabled = fixture({}, []);
  try {
    expect(legacy.code).not.toContain("#engagement");
    expect(enabled.code).not.toContain("initialVisitMismatch");
    expect(enabled.api().page).toBeTypeOf("function");
    enabled.signal();
    enabled.tick(5000);
    enabled.hide();
    expect(await enabled.records()).toEqual([]);
  } finally {
    legacy.win.close();
    enabled.win.close();
  }
});
it("does not count idle before the first trusted signal; caps time at the idle threshold and emits only once", async () => {
  const t = fixture({ idleTimeoutMs: 5000 });
  try {
    t.tick(10000);
    t.win.dispatchEvent(new t.win.Event("keydown"));
    t.tick(12000);
    t.hide();
    expect(await t.observations()).toHaveLength(0);
    t.show();
    t.tick(15000);
    t.signal();
    t.tick(17000);
    t.signal();
    t.tick(24000);
    t.hide();
    t.pagehide();
    const all = await t.records();
    const [evt] = await t.observations();
    expect(all.filter((r) => r.kind === "pageview")).toHaveLength(1);
    expect(evt.identity).toEqual({
      kind: "visit",
      visitId: all.find((r) => r.kind === "pageview")?.visitId,
    });
    expect(evt.context).toEqual({
      hostname: "example.com",
      pathname: "/__insightflare_path_withheld__",
    });
    expect(evt.properties).toEqual({
      activeMs: 7000,
      visibleMs: 9000,
      idleMs: 2000,
      endReason: "hidden",
      method: "activity_timeout",
    });
    expect(await t.observations()).toHaveLength(1);
  } finally {
    t.win.close();
  }
});
it("settles previous Visit on route and resets visible segment on BFCache; explicit grace is limited", async () => {
  const t = fixture(
    { initialActivity: "grace", idleTimeoutMs: 10000, minSegmentMs: 100 },
    ["pageview", "spa", "lifecycle"],
  );
  try {
    t.tick(7000);
    t.win.history.pushState({}, "", "/new");
    t.api().page();
    t.tick(8000);
    t.pagehide();
    const pageShow = new t.win.Event("pageshow");
    Object.defineProperty(pageShow, "persisted", { value: true });
    t.win.dispatchEvent(pageShow);
    t.tick(10000);
    t.hide();
    const rows = await t.observations();
    expect(rows.map((r) => r.properties.endReason)).toEqual([
      "route",
      "leave",
      "hidden",
    ]);
    expect(rows.map((r) => r.properties.activeMs)).toEqual([5000, 1000, 2000]);
    expect(new Set(rows.map((r) => r.identity.visitId)).size).toBe(3);
  } finally {
    t.win.close();
  }
});
it("does not observe editable/private targets, old consent epochs, or extra pieces beyond the view cap", async () => {
  const t = fixture({ maxSegmentsPerView: 1 });
  try {
    const input = t.win.document.createElement("input");
    t.win.document.body.append(input);
    t.tick(100);
    t.signal("keydown", input);
    t.tick(1500);
    t.hide();
    t.show();
    expect(await t.observations()).toHaveLength(0);
    t.tick(2000);
    t.signal();
    t.api().setMode("disabled");
    t.api().setMode("active");
    t.tick(5000);
    t.hide();
    expect(await t.observations()).toHaveLength(0);
    t.show();
    t.api().page();
    t.signal();
    t.tick(7000);
    t.hide();
    t.show();
    t.signal();
    t.tick(10000);
    t.hide();
    expect(await t.observations()).toHaveLength(1);
  } finally {
    t.win.close();
  }
});

it.each([false, true])(
  "drains a completed engagement segment on the same hide, without a second request (%s visibility-first)",
  async (visibilityFirst) => {
    let now = 0;
    const t = load(["pageview", "engagement", "queue"], {
      config: {
        ...settings({ minSegmentMs: 100 }),
        // Engagement reaches the batch threshold inside the close callback.
        queue: { batch: 2, wait: 30_000, retries: 0, max: 10 },
      },
      monotonicNow: () => now,
    });
    try {
      const key = new t.win.Event("keydown");
      Object.defineProperty(key, "isTrusted", { value: true });
      t.win.dispatchEvent(key);
      now = 2500;
      expect(t.sent).toHaveLength(0);
      if (visibilityFirst) t.hide();
      t.pagehide();
      await t.settle();
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].init?.keepalive).toBe(true);
      expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
      expect(t.sent[0].body.records).toEqual([
        expect.objectContaining({ kind: "pageview" }),
        expect.objectContaining({
          name: "#engagement",
          properties: expect.objectContaining({
            activeMs: 2500,
            endReason: visibilityFirst ? "hidden" : "leave",
          }),
        }),
      ]);
      t.api().flush();
      await t.settle();
      expect(t.sent).toHaveLength(1);
    } finally {
      t.win.close();
    }
  },
);
it("clears queued engagement and Visit before hide when the live mode revokes permission", async () => {
  let now = 0;
  const options: Record<string, unknown> = { mode: "active" };
  const t = load(["pageview", "engagement", "queue"], {
    options,
    config: {
      ...settings({ minSegmentMs: 100 }),
      queue: { batch: 4, wait: 30000, max: 10, retries: 0 },
    },
    monotonicNow: () => now,
  });
  try {
    const key = new t.win.Event("keydown");
    Object.defineProperty(key, "isTrusted", { value: true });
    t.win.dispatchEvent(key);
    now = 2500;
    options.mode = "disabled";
    t.pagehide();
    await t.settle();
    t.api().flush();
    expect(t.sent).toEqual([]);
  } finally {
    t.win.close();
  }
});

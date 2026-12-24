import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { load } from "./harness";

const url = "https://example.com/missing";
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => vi.useRealTimers());

describe("projected observation delivery permission", () => {
  it("statically omits the permission table and implementation without an observation consumer", () => {
    const direct = load([]);
    const queued = load(["queue"]);
    const projected = load(["printTracking"], { url });
    try {
      expect(direct.code).not.toContain(TRACKER_FRAGMENTS.observation);
      expect(queued.code).not.toContain(TRACKER_FRAGMENTS.observation);
      expect(projected.code).toContain(TRACKER_FRAGMENTS.observation);
    } finally {
      direct.win.close();
      queued.win.close();
      projected.win.close();
    }
  });

  it("fails closed before hooks if an observation is hand-assembled without its gate", async () => {
    const beforeSend = vi.fn((record: unknown) => record);
    const t = load(["printTracking"], {
      url,
      options: { beforeSend },
      rewriteScript: (code) => code.replace(TRACKER_FRAGMENTS.observation, ""),
    });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(false);
      expect(beforeSend).not.toHaveBeenCalled();
      t.api().track("ordinary");
      expect((await t.records()).map(({ name }) => name)).toEqual(["ordinary"]);
      expect(beforeSend).toHaveBeenCalledTimes(1);
    } finally {
      t.win.close();
    }
  });

  const signal = (t: ReturnType<typeof load>, name: string) =>
    Object.defineProperty(
      t.win.navigator,
      name === "DNT" ? "doNotTrack" : "globalPrivacyControl",
      { configurable: true, value: name === "DNT" ? "1" : true },
    );

  it("drops only queued observations after their plugin is disabled", async () => {
    const options = { disable: [] as string[] };
    const t = load(["printTracking", "queue"], { url, options });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
      t.api().track("ordinary");
      options.disable = ["printTracking"];
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
      expect((await t.records()).map(({ name }) => name)).toEqual(["ordinary"]);
    } finally {
      t.win.close();
    }
  });

  it.each(["DNT", "GPC"])(
    "drops the whole queue after a live %s change",
    async (name) => {
      const t = load(["printTracking", "queue"], { url });
      try {
        expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
        t.api().track("ordinary");
        signal(t, name);
        await vi.advanceTimersByTimeAsync(1000);
        expect(t.sent).toHaveLength(0);
      } finally {
        t.win.close();
      }
    },
  );

  it.each(["DNT", "GPC"])(
    "keeps observations despite %s when the site turned the signals off",
    async (name) => {
      const t = load(["printTracking", "queue"], {
        url,
        config: { respectPrivacySignals: false },
      });
      try {
        signal(t, name);
        expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
        t.api().track("ordinary");
        await vi.advanceTimersByTimeAsync(1000);
        expect((await t.records()).map(({ name }) => name)).toEqual([
          "#print",
          "ordinary",
        ]);
      } finally {
        t.win.close();
      }
    },
  );

  it.each([
    ["path", (r: any) => void (r.context.pathname = "/rewritten")],
    ["title", (r: any) => void (r.context.title = "Injected")],
    ["properties", (r: any) => void (r.properties.secret = "injected")],
    ["name", (r: any) => void (r.name = "renamed")],
  ])("drops an observation whose %s beforeSend changed", async (_, edit) => {
    const t = load(["printTracking"], {
      url,
      options: {
        beforeSend(record: unknown) {
          edit(record);
          return record;
        },
      },
    });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(false);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });

  it.each([false, true])(
    "adds no-referrer only for an observation (%s)",
    async (observed) => {
      const t = load(observed ? ["printTracking"] : [], { url });
      try {
        if (observed)
          expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
        else t.api().track("ordinary");
        await t.settle();
        expect(t.sent).toHaveLength(1);
        expect(t.sent[0].init?.referrerPolicy).toBe(
          observed ? "no-referrer" : undefined,
        );
      } finally {
        t.win.close();
      }
    },
  );

  it("does not resurrect denied observations across queue backoff", async () => {
    const options = { disable: [] as string[] };
    const t = load(["printTracking", "queue"], {
      url,
      options,
      status: (n) => (n < 2 ? 503 : 204),
    });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
      t.api().track("ordinary");
      t.api().flush();
      await t.settle();
      options.disable = ["printTracking"];
      await vi.advanceTimersByTimeAsync(2000);
      expect(t.sent).toHaveLength(2);
      options.disable = [];
      await vi.advanceTimersByTimeAsync(4000);
      expect(t.sent).toHaveLength(3);
      expect(t.sent[1].body.records).toEqual([t.sent[0].body.records[1]]);
      expect(t.sent[2].body.records).toEqual(t.sent[1].body.records);
    } finally {
      t.win.close();
    }
  });

  it("terminally drops an all-revoked batch rather than retrying it later", async () => {
    const options = { disable: [] as string[] };
    const t = load(["printTracking", "queue"], { url, options });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
      options.disable = ["printTracking"];
      t.api().flush();
      await t.settle();
      expect(t.sent).toHaveLength(0);
      options.disable = [];
      t.api().track("new");
      await vi.advanceTimersByTimeAsync(8000);
      expect(t.sent).toHaveLength(1);
      expect((await t.records()).map(({ name }) => name)).toEqual(["new"]);
    } finally {
      t.win.close();
    }
  });

  it("filters revoked observations from hidden keepalive without losing unrelated records", async () => {
    const options = { disable: [] as string[] };
    const t = load(["printTracking", "queue"], { url, options });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
      t.api().track("keepalive");
      options.disable = ["printTracking"];
      t.hide();
      t.pagehide();
      t.pageshow(true);
      t.show();
      options.disable = [];
      await vi.advanceTimersByTimeAsync(8000);
      expect(t.sendBeacon).not.toHaveBeenCalled();
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].init?.keepalive).toBe(true);
      expect(t.sent[0].init?.referrerPolicy).toBeUndefined();
      expect((await t.records()).map(({ name }) => name)).toEqual([
        "keepalive",
      ]);
    } finally {
      t.win.close();
    }
  });

  it("uses referrer-less fetch, not Beacon, for allowed observations during page hide", async () => {
    const t = load(["printTracking", "queue"], { url });
    try {
      expect(t.api().reportPrintDialog("dialog_opened")).toBe(true);
      t.hide();
      await t.settle();
      expect(t.sendBeacon).not.toHaveBeenCalled();
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].init).toEqual(
        expect.objectContaining({
          keepalive: true,
          referrerPolicy: "no-referrer",
          credentials: "omit",
        }),
      );
      expect((await t.records()).map(({ name }) => name)).toEqual(["#print"]);
    } finally {
      t.win.close();
    }
  });
});

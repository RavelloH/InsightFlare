// Consent at real asynchronous SDK entry points; execute assembled fragments.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { load } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-18T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const hints = (resolve: Array<(value: object) => void>) => {
  const get = vi.fn(() => new Promise<object>((done) => resolve.push(done)));
  const before = (win: { navigator: object }) =>
    Object.defineProperty(win.navigator, "userAgentData", {
      value: { platform: "Test", getHighEntropyValues: get },
    });
  return { get, before };
};

describe("R10 consent transitions at asynchronous SDK entry points", () => {
  for (const revoked of ["disabled", "pending"]) {
    for (const source of ["live", "explicit"]) {
      it("discards Vitals while " + revoked + " (" + source + ")", async () => {
        const options: Record<string, unknown> = { mode: "active" };
        const t = load(["vitals", "lifecycle", "deferred"], { options });
        t.api().page();
        if (source === "live") options.mode = revoked;
        else t.api().setMode(revoked);
        t.observers
          .find(({ type }) => type === "largest-contentful-paint")!
          .emit([{ startTime: 12345 }]);
        if (source === "live") options.mode = "active";
        else t.api().setMode("active");
        t.pagehide();
        t.api().track("fresh");
        const records = await t.records();
        expect(records.filter((r) => r.kind === "performance")).toEqual([]);
        expect(records.map((r) => r.name ?? r.kind)).toEqual([
          "pageview",
          "fresh",
        ]);
      });
    }

    it("does not retain hints fulfilled during live " + revoked, async () => {
      const resolve: Array<(value: object) => void> = [];
      const { get, before } = hints(resolve);
      const options: Record<string, unknown> = { mode: "active" };
      const t = load(["hints", "deferred"], { options, before });
      options.mode = revoked;
      resolve[0]({ platform: "Test", model: "private-mid-revocation" });
      await t.settle();
      options.mode = "active";
      t.api().track("fresh");
      expect(
        (await t.records())[0].context.uaClientHints?.model,
      ).toBeUndefined();
      expect(get).toHaveBeenCalledTimes(2);
      resolve[1]({ platform: "Test", model: "fresh-model" });
      await t.settle();
      t.api().track("later");
      expect((await t.records())[1].context.uaClientHints.model).toBe(
        "fresh-model",
      );
    });
  }

  it("does not keep a path sampled by DOM ready while consent is disabled", async () => {
    const resolve: Array<(value: object) => void> = [];
    const { before } = hints(resolve);
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["hints", "pageview"], {
      options,
      before,
      readyState: "loading",
    });
    options.mode = "disabled";
    t.win.history.replaceState({}, "", "/private-at-dom-ready");
    Object.defineProperty(t.doc, "readyState", {
      configurable: true,
      value: "complete",
    });
    t.doc.dispatchEvent(new t.win.Event("DOMContentLoaded"));
    options.mode = "active";
    t.win.history.replaceState({}, "", "/public-on-grant");
    resolve[0]({ platform: "Test" });
    await t.settle();
    t.api().getMode();
    resolve[1]?.({ platform: "Test" });
    await t.settle();
    expect((await t.records()).map((r) => r.context.pathname)).toEqual([
      "/public-on-grant",
    ]);
  });
});

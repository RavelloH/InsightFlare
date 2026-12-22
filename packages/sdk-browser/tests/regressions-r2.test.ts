// Regressions from the review of 38b6729c (R06–R09). Each case runs the real
// assembled script.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validateCollectBatchV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { load } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const POLICY = "policy-v7";
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const names = (records: Array<Record<string, any>>) =>
  records.map((record) => record.name ?? record.kind);
const inits = (t: ReturnType<typeof load>) =>
  t.fetch.mock.calls.map(([, init]) => init as RequestInit);

describe("R06 automatic entry points observe live options first", () => {
  it("resumes declarative clicks after a live re-grant without an API call", async () => {
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["pageview", "click"], { options });
    const button = t.doc.createElement("button");
    button.setAttribute("data-insightflare-event", "cta");
    t.doc.body.appendChild(button);
    expect(names(await t.records())).toEqual(["pageview"]);
    options.mode = "disabled";
    expect(t.api().getMode()).toBe("disabled");
    options.mode = "active";
    button.click();
    const records = await t.records();
    expect(names(records)).toEqual(["pageview", "pageview", "cta"]);
    expect(records[2].identity).toEqual({
      kind: "visit",
      visitId: records[1].visitId,
    });
  });

  it("does not attach a lifecycle fact to a Visit voided by a live change", async () => {
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["pageview", "lifecycle", "deferred"], { options });
    t.hide();
    const [pageview, hidden] = await t.records();
    expect(hidden).toMatchObject({ kind: "visibility", state: "hidden" });
    options.mode = "pending";
    t.show();
    t.api().setMode("active");
    const after = (await t.records()).slice(2);
    expect(
      after.filter((record) => record.visitId == pageview.visitId),
    ).toEqual([]);
  });

  it("resumes SPA routes after a live re-grant", async () => {
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["spa"], { options });
    t.win.history.pushState({}, "", "/one");
    vi.advanceTimersByTime(300);
    options.mode = "disabled";
    t.api().getMode();
    options.mode = "active";
    t.win.history.pushState({}, "", "/two");
    vi.advanceTimersByTime(300);
    const records = await t.records();
    expect(records.map((record) => record.context.pathname)).toEqual([
      "/one",
      "/two",
    ]);
  });

  it("drops an SPA route pending across a live revocation", async () => {
    const options: Record<string, unknown> = { mode: "active" };
    const t = load(["spa"], { options });
    t.win.history.pushState({}, "", "/old");
    options.mode = "disabled";
    vi.advanceTimersByTime(300);
    options.mode = "active";
    t.api().getMode();
    vi.advanceTimersByTime(300);
    expect(await t.records()).toEqual([]);
  });
});

describe("R07 Vitals measured while disabled are never reported", () => {
  it("ignores observer callbacks that arrive while disabled", async () => {
    const options: Record<string, unknown> = {};
    const t = load(["vitals", "lifecycle"], { options });
    t.api().page();
    options.disable = ["vitals"];
    t.observers
      .find(({ type }) => type == "largest-contentful-paint")!
      .emit([{ startTime: 12345 }]);
    options.disable = [];
    t.pagehide();
    const records = await t.records();
    expect(records.some((record) => record.metrics?.lcp == 12345)).toBe(false);
    expect(names(records)).toEqual(["pageview", "leave"]);
  });

  it("keeps reporting while enabled", async () => {
    const t = load(["vitals", "lifecycle"]);
    t.api().page();
    t.observers
      .find(({ type }) => type == "largest-contentful-paint")!
      .emit([{ startTime: 321 }]);
    t.pagehide();
    const records = await t.records();
    expect(
      records.find((record) => record.kind == "performance"),
    ).toMatchObject({ metrics: { lcp: 321 } });
  });
});

describe("R08 Queue isolates unsendable records at hide", () => {
  const queue = (status?: (call: number) => number | Promise<number>) =>
    load(["queue"], {
      config: { queue: { batch: 10, wait: 60_000, retries: 0, max: 50 } },
      status,
    });

  for (const size of [70_000, 50_000]) {
    it(`drops a ${size}-character record and still sends its neighbors`, async () => {
      const t = queue();
      t.api().track("before", { x: "ok" });
      t.api().track("too-big", { str: "a".repeat(size) });
      t.api().track("valid", { x: "ok" });
      t.pagehide();
      await t.settle();
      for (const init of inits(t))
        expect(utf8(init.body as string)).toBeLessThanOrEqual(48 * 1024);
      expect(names(await t.records())).toEqual(["before", "valid"]);
    });
  }

  it("sends a record that exactly fits the 48 KiB request limit", async () => {
    // Measure the request for an empty string, then fill to the limit.
    const t = queue();
    t.api().track("probe", { s: "" });
    t.pagehide();
    await t.settle();
    const probe = utf8(inits(t)[0].body as string);
    const fill = 48 * 1024 - probe;
    const u = queue();
    u.api().track("probe", { s: "x".repeat(fill) });
    u.pagehide();
    await u.settle();
    expect(utf8(inits(u)[0].body as string)).toBe(48 * 1024);
    expect(names(await u.records())).toEqual(["probe"]);
  });

  it("does not grant a fresh keepalive budget to a pagehide after hidden", async () => {
    // Keepalive requests stay in flight; the browser quota is shared.
    const t = queue(() => new Promise<number>(() => {}));
    const wide = (i: number) => ({
      s: "汉".repeat(499) + (i % 10),
      t: "字".repeat(500),
      u: "数".repeat(500),
      v: "据".repeat(500),
    });
    for (let i = 0; i < 9; i++) t.api().track("h" + i, wide(i));
    t.hide();
    for (let i = 0; i < 9; i++) t.api().track("p" + i, wide(i));
    t.pagehide();
    const keepalive = inits(t).filter((init) => init.keepalive);
    const total = keepalive.reduce(
      (sum, init) => sum + utf8(init.body as string),
      0,
    );
    expect(total).toBeLessThanOrEqual(64 * 1024);
    for (const init of keepalive)
      expect(
        validateCollectBatchV1(JSON.parse(init.body as string), Date.now()).ok,
      ).toBe(true);
  });

  it("keeps valid multi-byte and emoji records deliverable", async () => {
    const t = queue();
    t.api().track("emoji", { s: "😀".repeat(250) });
    t.api().track("cjk", { s: "统".repeat(500) });
    t.pagehide();
    await t.settle();
    expect(names(await t.records())).toEqual(["emoji", "cjk"]);
  });
});

describe("R09 collector requests omit credentials", () => {
  it("omits credentials on POST, keepalive POST, retry and renewal", async () => {
    const t = load(["pageview", "lifecycle"], {
      config: { policy: POLICY },
      status: (call) => (call == 1 ? 401 : 204),
      refresh: () =>
        new Response(null, {
          headers: {
            "x-insightflare-collect-token": "renewed",
            "x-insightflare-tracker-policy": POLICY,
          },
        }),
    });
    t.pagehide();
    await t.settle();
    const calls = t.fetch.mock.calls;
    expect(calls.map(([url]) => String(url).includes("if_refresh"))).toEqual([
      false,
      false,
      true,
      false,
    ]);
    for (const [, init] of calls)
      expect(init).toMatchObject({ credentials: "omit" });
    expect(inits(t)[1].keepalive).toBe(true);
  });
});

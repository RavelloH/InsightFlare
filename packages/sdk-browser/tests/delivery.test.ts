import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { load } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const names = (records: Array<Record<string, any>>) =>
  records.map((record) => record.name ?? record.kind);

const POLICY = "policy-v7";
const refreshed = (policy = POLICY) =>
  new Response("unused script body", {
    headers: {
      "X-InsightFlare-Collect-Token": "renewed_token",
      "X-InsightFlare-Tracker-Policy": policy,
    },
  });

describe("Direct and passive renewal", () => {
  it("uses the injected credential immediately on first grant", async () => {
    const t = load(["deferred"], {
      config: { policy: POLICY },
      options: { mode: "pending" },
    });
    t.api().track("pending");
    expect(t.fetch).not.toHaveBeenCalled();
    t.api().setMode("active");
    expect(names(await t.records())).toEqual(["pending"]);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.sent[0].body.collectToken).toBe("token_test");
  });

  it("coalesces concurrent 401s and retries each captured body once", async () => {
    const refresh = vi.fn(() => refreshed());
    const t = load([], {
      config: { policy: POLICY },
      status: (attempt) => (attempt < 2 ? 401 : 204),
      refresh,
    });
    t.api().track("original");
    t.api().track("other");
    await t.settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(
      "https://collector.test/script.js?siteId=site_test&if_refresh=1",
      expect.objectContaining({ credentials: "omit" }),
    );
    expect(t.sent).toHaveLength(4);
    for (const item of t.sent.slice(0, 2)) {
      const retry = t.sent
        .slice(2)
        .find(
          (next) => next.body.records[0].name === item.body.records[0].name,
        );
      expect(retry?.body.records).toEqual(item.body.records);
      expect(retry?.body.collectToken).toBe("renewed_token");
    }
  });

  it("never retries after an observed policy change or a second 401", async () => {
    for (const samePolicy of [false, true]) {
      const refresh = vi.fn(() => refreshed(samePolicy ? POLICY : "changed"));
      const t = load([], {
        config: { policy: POLICY },
        status: () => 401,
        refresh,
      });
      t.api().track("x");
      await t.settle();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(t.sent).toHaveLength(samePolicy ? 2 : 1);
    }
  });

  it("ignores a late credential after revoke", async () => {
    let finish!: (response: Response) => void;
    const t = load([], {
      config: { policy: POLICY },
      status: (attempt) => (!attempt ? 401 : 204),
      refresh: () => new Promise((resolve) => (finish = resolve)),
    });
    t.api().track("old");
    await t.settle();
    t.api().setMode("disabled");
    t.api().setMode("active");
    finish(refreshed());
    await t.settle();
    t.api().track("new");
    expect(names(await t.records())).toEqual(["old", "new"]);
    expect(t.sent[1].body.collectToken).toBe("token_test");
  });

  it("does not renew or retry a pending 401 after live disable", async () => {
    let finish!: (status: number) => void;
    const options = { mode: "active" };
    const refresh = vi.fn(() => refreshed());
    const t = load([], {
      config: { policy: POLICY },
      options,
      status: () => new Promise((resolve) => (finish = resolve)),
      refresh,
    });
    t.api().track("old");
    options.mode = "disabled";
    // Don't call another SDK API to synchronize the declarative option.
    finish(401);
    await t.settle();
    expect(refresh).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(1);
  });

  it("does not install a late renewal after live disable", async () => {
    let finish!: (response: Response) => void;
    const options = { mode: "active" };
    const t = load([], {
      config: { policy: POLICY },
      options,
      status: (call) => (call ? 204 : 401),
      refresh: () => new Promise((resolve) => (finish = resolve)),
    });
    t.api().track("old");
    await t.settle();
    options.mode = "disabled";
    finish(refreshed());
    await t.settle();
    expect(t.sent).toHaveLength(1);
    options.mode = "active";
    t.api().track("new");
    expect(names(await t.records())).toEqual(["old", "new"]);
    expect(t.sent[1].body.collectToken).toBe("token_test");
  });

  it("does not retry ordinary delivery failures in Direct", async () => {
    const t = load([], { status: () => 503 });
    t.api().track("one");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("deferred reporting", () => {
  it("holds pending records and releases the originals on grant", async () => {
    const t = load(["pageview", "deferred"], { options: { mode: "pending" } });
    t.api().track("a");
    vi.advanceTimersByTime(1000);
    t.api().track("b");
    expect(t.fetch).not.toHaveBeenCalled();
    t.api().setMode("active");
    const records = await t.records();
    expect(names(records)).toEqual(["pageview", "a", "b"]);
    expect(records[1].occurredAt).toBe(records[0].occurredAt);
    expect(records[1].identity).toEqual({
      kind: "visit",
      visitId: records[0].visitId,
    });
    // the auto pageview is not duplicated after grant
    t.api().setMode("pending");
    t.api().setMode("active");
    expect(await t.records()).toHaveLength(3);
  });

  it("discards pending records when consent is denied", async () => {
    const t = load(["pageview", "deferred"], { options: { mode: "pending" } });
    t.api().track("a");
    t.api().setMode("disabled");
    t.api().setMode("active");
    const records = await t.records();
    // a fresh visit starts after re-enabling; nothing from the pending phase
    expect(names(records)).toEqual(["pageview"]);
    expect(records[0].occurredAt).toBe(Date.now());
  });

  it("bounds the buffer and drops stale records", async () => {
    const t = load(["deferred"], {
      options: { mode: "pending" },
      config: { deferred: { max: 2, ttl: 5000 } },
    });
    t.api().track("old");
    vi.advanceTimersByTime(6000);
    t.api().track("x");
    t.api().track("y");
    t.api().track("z");
    t.api().setMode("active");
    expect(names(await t.records())).toEqual(["y", "z"]);
  });

  it("does not let lifecycle beacons leak pending data", async () => {
    const t = load(["pageview", "lifecycle", "deferred"], {
      options: { mode: "pending" },
    });
    t.hide();
    t.pagehide();
    expect(await t.records()).toEqual([]);
  });
});

describe("delivery queue", () => {
  it("does not reset the oldest partial batch deadline on arrival", async () => {
    const t = load(["queue"], {
      config: { queue: { batch: 10, wait: 1000, retries: 2, max: 50 } },
    });
    t.api().track("first");
    vi.advanceTimersByTime(900);
    t.api().track("second");
    vi.advanceTimersByTime(99);
    expect(t.fetch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await t.settle();
    expect(t.sent.map((entry) => names(entry.body.records))).toEqual([
      ["first", "second"],
    ]);
  });

  it("batches until the wait elapses or the batch is full", async () => {
    const t = load(["queue"], {
      config: { queue: { batch: 3, wait: 1000, retries: 2, max: 50 } },
    });
    t.api().track("a");
    t.api().track("b");
    expect(t.fetch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    await t.settle();
    expect(t.sent.map((entry) => names(entry.body.records))).toEqual([
      ["a", "b"],
    ]);
    t.api().track("c");
    t.api().track("d");
    t.api().track("e");
    await t.settle();
    expect(t.sent.map((entry) => names(entry.body.records))).toEqual([
      ["a", "b"],
      ["c", "d", "e"],
    ]);
  });

  it("flush() sends now", async () => {
    const t = load(["queue"]);
    t.api().track("a");
    t.api().flush();
    await t.settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("retries 503 and network failures with the original records, bounded", async () => {
    const statuses = [503, -1, 503, 204];
    const t = load(["queue"], { status: (call) => statuses[call] ?? 204 });
    t.api().track("a");
    t.api().flush();
    await t.settle();
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    // retries: 2 → three attempts in total, then the batch is dropped
    expect(t.fetch).toHaveBeenCalledTimes(3);
    const ids = t.sent.map((entry) => entry.body.records[0].recordId);
    expect(new Set(ids).size).toBe(1);
    const times = t.sent.map((entry) => entry.body.records[0].occurredAt);
    expect(new Set(times).size).toBe(1);
  });

  it("isolates records after 422/413 and drops what is still rejected", async () => {
    const t = load(["queue"], {
      status: (call) => (call === 0 ? 422 : call === 2 ? 422 : 204),
    });
    t.api().track("good1");
    t.api().track("bad");
    t.api().track("good2");
    t.api().flush();
    for (let i = 0; i < 6; i += 1) await t.settle();
    expect(t.sent.map((entry) => names(entry.body.records))).toEqual([
      ["good1", "bad", "good2"],
      ["good1"],
      ["bad"],
      ["good2"],
    ]);
  });

  it("does not retry 401 when no fingerprinted refresh contract was installed", async () => {
    const t = load(["queue"], { status: () => 401 });
    t.api().track("a");
    t.api().flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  // 422 rejects the whole batch; isolating each record keeps valid neighbors
  // without trusting the error body.
  it("keeps valid neighbors of an atomically rejected 422 batch", async () => {
    const t = load(["queue"], {
      respond: (_status, call) =>
        call === 0 || call === 2
          ? Response.json(
              {
                ok: false,
                error: "invalid_records",
                issues: [{ index: 1, field: "name", code: "invalid_name" }],
              },
              { status: 422 },
            )
          : new Response(null, { status: 204 }),
    });
    t.api().track("good1");
    t.api().track("bad");
    t.api().track("good2");
    t.api().flush();
    for (let i = 0; i < 10; i++) await t.settle();
    expect(t.sent.map((entry) => names(entry.body.records))).toEqual([
      ["good1", "bad", "good2"],
      ["good1"],
      ["bad"],
      ["good2"],
    ]);
    expect(t.sent.slice(1).map((entry) => entry.body.records[0])).toEqual(
      t.sent[0].body.records,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fetch).toHaveBeenCalledTimes(4);
  });

  it("respects Retry-After and never re-arms a retry after pending", async () => {
    const t = load(["queue", "deferred"], {
      config: { deferred: { max: 5, ttl: 120_000 } },
      respond: (_status, call) =>
        call < 2
          ? new Response(null, {
              status: 503,
              headers: { "retry-after": "5" },
            })
          : new Response(null, { status: 204 }),
    });
    t.api().track("a");
    t.api().flush();
    await t.settle();
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.api().setMode("pending");
    t.api().track("newly pending");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.api().setMode("active");
    t.api().flush();
    expect(names(await t.records())).toEqual(["a", "a", "newly pending"]);
  });

  it("does not resume a queued retry after a live option disables delivery", async () => {
    const options = { mode: "active" };
    const t = load(["queue"], { options, status: () => 503 });
    t.api().track("old");
    t.api().flush();
    await t.settle();
    options.mode = "disabled";
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("never resends an in-flight 503 that finishes after pending and grant", async () => {
    let finish!: (status: number) => void;
    const t = load(["queue"], {
      status: () => new Promise((resolve) => (finish = resolve)),
    });
    t.api().track("old");
    t.api().flush();
    t.api().setMode("pending");
    t.api().setMode("active");
    finish(503);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names(await t.records())).toEqual(["old"]);
  });

  it("uses keepalive only for requests started while hiding", async () => {
    const t = load(["pageview", "lifecycle"]);
    expect(t.sent[0].init?.keepalive).toBe(false);
    t.hide();
    expect(t.sent[1].init?.keepalive).toBe(true);
    t.api().track("later");
    expect(t.sent[2].init?.keepalive).toBe(false);
    expect(names(await t.records())).toEqual([
      "pageview",
      "visibility",
      "later",
    ]);
  });

  it("flushes everything with keepalive when the page is hidden", async () => {
    const t = load(["pageview", "lifecycle", "queue"]);
    t.api().track("a");
    t.hide();
    await t.settle();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].init?.keepalive).toBe(true);
    expect(names(t.sent[0].body.records)).toEqual([
      "pageview",
      "a",
      "visibility",
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("splits large hide flushes into collector-sized requests", async () => {
    const t = load(["queue"], {
      config: { queue: { batch: 20, wait: 60_000, retries: 0, max: 100 } },
    });
    for (let i = 0; i < 19; i += 1)
      t.api().track("e" + i, { blob: "x".repeat(4000) });
    t.hide();
    await t.settle();
    // Only what fits the 64 KiB keepalive budget leaves while hiding; the
    // living page sends the rest normally.
    expect(t.sent.every((entry) => entry.init?.keepalive)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent.length).toBeGreaterThan(1);
    for (const entry of t.sent) {
      expect(new Blob([entry.init!.body as string]).size).toBeLessThanOrEqual(
        48 * 1024,
      );
    }
    expect(t.sent.flatMap((entry) => entry.body.records)).toHaveLength(19);
  });

  it("clears the queue and cancels retries when disabled", async () => {
    const t = load(["queue"], { status: () => 503 });
    t.api().track("a");
    t.api().flush();
    await t.settle();
    t.api().track("b");
    t.api().setMode("disabled");
    await vi.advanceTimersByTimeAsync(60_000);
    t.api().setMode("active");
    t.api().flush();
    await t.settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("discards old active queued data when consent becomes pending", async () => {
    const t = load(["queue"]);
    t.api().track("a");
    t.api().setMode("pending");
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.fetch).not.toHaveBeenCalled();
    t.api().setMode("active");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.sent).toEqual([]);
  });

  it("bounds memory", async () => {
    const t = load(["queue"], {
      config: { queue: { batch: 20, wait: 60_000, retries: 0, max: 3 } },
      status: () => new Promise(() => {}),
    });
    t.api().track("inflight");
    for (const name of ["a", "b", "c", "d"]) t.api().track(name);
    t.api().flush();
    t.hide();
    await t.settle();
    expect(names(t.sent[t.sent.length - 1].body.records)).toEqual([
      "b",
      "c",
      "d",
    ]);
  });
});

describe("deferred + queue", () => {
  it("starts the queue timer on grant without an explicit flush", async () => {
    const t = load(["deferred", "queue"], { options: { mode: "pending" } });
    t.api().track("pending");
    t.api().setMode("active");
    expect(t.fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(t.fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(names(await t.records())).toEqual(["pending"]);
  });

  it("keeps pending data out of the queue until consent", async () => {
    const t = load(["deferred", "queue", "lifecycle", "pageview"], {
      options: { mode: "pending" },
    });
    t.api().track("pending");
    t.hide();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent).toEqual([]);
    t.show();
    t.api().setMode("active");
    t.api().flush();
    await t.settle();
    // Lifecycle records captured while pending are legitimate pending data.
    expect(
      t.sent
        .flatMap((entry) => entry.body.records)
        .map((record) => record.name ?? record.state ?? record.kind),
    ).toEqual(["pageview", "pending", "hidden", "visible"]);
  });

  it("revocation drops both pending and queued records", async () => {
    const t = load(["deferred", "queue"]);
    t.api().track("queued");
    t.api().setMode("pending");
    t.api().track("pending");
    t.api().setMode("disabled");
    t.api().setMode("active");
    t.api().flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent).toEqual([]);
  });
});

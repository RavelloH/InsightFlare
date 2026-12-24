import { expect, it, vi } from "vitest";

import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { BASE_CONFIG, load } from "./harness";

it("projects collection and hook copies without merging SPA route identities", async () => {
  const prior = "https://external.test/source?source=original";
  const raw =
    "https://example.com/start?utm_source=sample&private=url-fixture-one#panel=report&private=hash-fixture";
  const hook = vi.fn((url: URL) => url);
  const t = load(["spa"], {
    url: raw,
    config: {
      allowPageUrlHook: true,
      urlParameterPolicy: {
        query: { mode: "allow", keep: ["utm_source"], redact: [] },
        hash: { mode: "allow", keep: ["panel"], redact: [] },
      },
    },
    options: { transformUrl: hook },
    before: (win) =>
      Object.defineProperty(win.document, "referrer", { value: prior }),
  });
  try {
    t.api().page();
    t.api().track("first");
    expect(t.win.location.href).toBe(raw);
    t.win.history.pushState(
      {},
      "",
      "/start?utm_source=sample&private=url-fixture-two#panel=report&private=hash-fixture",
    );
    t.api().track("second");
    const records = await t.records();
    expect(records.map((r) => r.kind)).toEqual([
      "pageview",
      "event",
      "pageview",
      "event",
    ]);
    expect(records[2].previousVisitId).toBe(records[0].visitId);
    expect(records[2].visitId).not.toBe(records[0].visitId);
    for (const r of records)
      expect(r.context).toMatchObject({
        query: "?utm_source=sample",
        hash: "#panel=report",
      });
    expect(records[0].context.referrerUrl).toBe(prior);
    expect(records[2].context.referrerUrl).toBe(
      "https://example.com/start?utm_source=sample#panel=report",
    );
    expect(hook.mock.calls.map(([u]) => u.href)).toEqual([
      "https://example.com/start?utm_source=sample#panel=report",
      "https://example.com/start?utm_source=sample#panel=report",
    ]);
    expect(JSON.stringify(records)).not.toContain("fixture");
    expect(
      t.sent.every((send) => send.init?.referrerPolicy === "no-referrer"),
    ).toBe(true);
    expect(t.win.location.href).toContain("url-fixture-two");
  } finally {
    await t.win.happyDOM.close();
  }
});

it("keeps the old script exactly when both global URL switches remove configured policy fields", () => {
  const base = { ...BASE_CONFIG, query: false, hash: false };
  expect(
    assembleTracker(TRACKER_FRAGMENTS, ["spa"], {
      ...base,
      urlParameterPolicy: {
        query: { mode: "allow", keep: ["query-fixture"], redact: [] },
        hash: { mode: "remove", remove: ["hash-fixture"], redact: [] },
      },
    }),
  ).toBe(assembleTracker(TRACKER_FRAGMENTS, ["spa"], base));
});

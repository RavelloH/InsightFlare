import { describe, expect, it } from "vitest";

import { executeDemoBrowserQuery } from "./browser-query";
import { executeDemoExplore } from "./explore";

const now = Date.parse("2026-12-16T15:00:00Z");
const range = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
} as const;
const visit = {
  source: "visit",
  timeRange: range,
  measures: [
    { id: "views", operation: "metric", metric: "views" },
    { id: "visitors", operation: "metric", metric: "visitors" },
  ],
  dimensions: [
    { id: "path", field: { kind: "visit", field: "pathname" } },
    { id: "device", field: { kind: "visit", field: "deviceType" } },
  ],
  page: { limit: 2 },
};

describe("Unified Explore browser fixture", () => {
  it("returns grouped visits with explicitly mock provenance and bound continuation", () => {
    const first = executeDemoExplore("demo-site-001", visit, now);
    expect(first).toMatchObject({
      status: 200,
      payload: {
        ok: true,
        data: {
          source: "visit",
          pagination: { hasMore: true },
          rows: expect.any(Array),
        },
        meta: { source: "mock", approximateVisitors: true },
      },
    });
    if (!first.payload.ok) throw new Error("Visit fixture did not run");
    expect(first.payload.data.rows[0]?.measures.views).toBeGreaterThan(0);
    const cursor = first.payload.data.pagination.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const next = executeDemoExplore(
      "demo-site-001",
      { ...visit, page: { limit: 2, cursor } },
      now,
    );
    if (!next.payload.ok) throw new Error("Visit continuation did not run");
    expect(next.payload.data.rows[0]?.key).not.toBe(
      first.payload.data.rows[0]?.key,
    );
    expect(
      executeDemoExplore(
        "demo-site-002",
        { ...visit, page: { limit: 2, cursor } },
        now,
      ),
    ).toMatchObject({
      status: 400,
      payload: { ok: false, error: { kind: "invalid-cursor" } },
    });
  });

  it("keeps the first captured time for a moving preset", () => {
    const query = {
      ...visit,
      timeRange: { kind: "preset", preset: "last_7_days", timeZone: "UTC" },
    };
    const first = executeDemoExplore("demo-site-001", query, now);
    if (!first.payload.ok) throw new Error("Preset fixture did not run");
    const cursor = first.payload.data.pagination.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const next = executeDemoExplore(
      "demo-site-001",
      { ...query, page: { limit: 2, cursor } },
      now + 2000,
    );
    if (!next.payload.ok) throw new Error("Preset continuation did not run");
    expect(next.payload.meta.time.capturedAtMs).toBe(now);
    expect(next.payload.data.rows[0]?.key).not.toBe(
      first.payload.data.rows[0]?.key,
    );
  });

  it("accepts both sources through the existing browser transport but not a public share", async () => {
    const path = "/api/private/explore?siteId=demo-site-001";
    expect(await executeDemoBrowserQuery(path, "POST", visit)).toMatchObject({
      status: 200,
      payload: { data: { source: "visit" }, meta: { source: "mock" } },
    });
    expect(
      await executeDemoBrowserQuery(path, "POST", {
        source: "event",
        timeRange: range,
        measures: [{ id: "events", operation: "count", entity: "event" }],
      }),
    ).toMatchObject({
      status: 200,
      payload: { data: { source: "event" }, meta: { source: "mock" } },
    });
    expect(
      (
        await executeDemoBrowserQuery(
          "/api/public/share/acme-corp-com/explore",
          "POST",
          visit,
        )
      ).status,
    ).toBe(404);
  });
});

describe("Demo Explore rejections", () => {
  it("validates the fact brush against the queried source", () => {
    const brush = { source: "event", fromMs: now - 3600_000, toMs: now };
    expect(
      executeDemoExplore("demo-site-001", visit, now, brush as never),
    ).toMatchObject({
      status: 400,
      payload: { ok: false },
    });
    expect(
      executeDemoExplore("demo-site-001", visit, now, {
        ...brush,
        source: "visit",
        fromMs: now,
      } as never),
    ).toMatchObject({ status: 400 });
    expect(
      executeDemoExplore("demo-site-001", visit, now, {
        source: "visit",
        fromMs: Date.parse(range.from),
        toMs: Date.parse(range.to),
      }),
    ).toMatchObject({ status: 200 });
  });

  it.each(["not-a-cursor", btoa(JSON.stringify({ v: 1 })), ""])(
    "refuses the foreign cursor %j",
    (cursor) => {
      expect(
        executeDemoExplore(
          "demo-site-001",
          { ...visit, page: { limit: 2, cursor } },
          now,
        ).status,
      ).toBe(400);
    },
  );

  it("names the statistic a field cannot answer", () => {
    const result = executeDemoExplore(
      "demo-site-001",
      {
        source: "visit",
        timeRange: range,
        measures: [],
        statistics: [
          {
            id: "median",
            operation: "median",
            field: { kind: "visit", field: "pathname" },
          },
        ],
      },
      now,
    );
    expect(result).toMatchObject({ status: 400, payload: { ok: false } });
  });
});

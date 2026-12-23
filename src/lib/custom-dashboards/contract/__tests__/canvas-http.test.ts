import { describe, expect, it } from "vitest";

import {
  acceptsCanvasCardBatchStream,
  CANVAS_CARD_BATCH_LIMIT,
  CANVAS_CARD_BATCH_STREAM_TYPE,
  type CanvasCardBatchStreamLine,
  canvasDashboardNavigationHref,
  canvasSavedCardBatchRequest,
  canvasSavedCardRequest,
  createCanvasCardBatchStreamDecoder,
  encodeCanvasCardBatchStreamLine,
  parseCanvasCardBatchIds,
  requestsPrivateScopedCanvas,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  parseCanvasCardSelection,
  privateCanvasObservedPreviewIdentity,
  privateCanvasObservedPreviewRequestSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { previousComparisonWindow } from "@/lib/dashboard/comparison-query";

describe("authorized Canvas comparison wire", () => {
  it("partitions the observed preview identity by actual capability, scope, grant and report", () => {
    const input = privateCanvasObservedPreviewRequestSchema.parse({
      capability: "session.observed_views_histogram",
      source: { type: "sites", siteIds: ["a", "b"] },
      timeRange: {
        kind: "absolute",
        from: "2026-11-01T05:00:00.000Z",
        to: "2026-11-01T07:00:00.000Z",
        timeZone: "America/New_York",
      },
    });
    const key = (request = input, grants = ["a", "b"], viewer = "owner") =>
      privateCanvasObservedPreviewIdentity(
        viewer,
        "dashboard",
        1,
        grants,
        request,
      );
    expect(
      key({ ...input, source: { type: "sites", siteIds: ["b", "a"] } }, [
        "b",
        "a",
      ]),
    ).toBe(key());
    expect(
      key({ ...input, source: { type: "team", teamId: "team" } }),
    ).not.toBe(key());
    expect(
      key({ ...input, capability: "visitor.observed_sessions_histogram" }),
    ).not.toBe(key());
    expect(
      key({
        ...input,
        timeRange: { ...input.timeRange, to: "2026-11-01T08:00:00.000Z" },
      }),
    ).not.toBe(key());
    expect(
      key({ ...input, timeRange: { ...input.timeRange, timeZone: "UTC" } }),
    ).not.toBe(key());
    expect(key(input, ["a"])).not.toBe(key());
    expect(key(input, ["a", "b"], "other")).not.toBe(key());
  });

  it("links only metadata-marked private teams to the exact versioned page", () => {
    const href = "/zh/app/team/dashboards/board?filter%5Bcountry%5D=CN";
    expect(canvasDashboardNavigationHref(href, {})).toBe(href);
    const scoped = canvasDashboardNavigationHref(href, {
      privateScopedConfigVersion: 3,
    });
    expect(scoped).toBe(href + "&configVersion=3");
    expect(requestsPrivateScopedCanvas(scoped.split("?")[1]!)).toBe(true);
    expect(
      requestsPrivateScopedCanvas("?configVersion=3&configVersion=2"),
    ).toBe(false);
  });
  it("accepts only bounded distinct saved-card IDs, with one canonical read selection", () => {
    const selection = {
      comparison: "off",
      filterDsl: 'page.path eq "/ref?kind=a&source=dashboard"',
      interval: "day",
    } as const;
    const path = canvasSavedCardBatchRequest(
      "a/b",
      ["left", "right"],
      selection,
    );
    const parsed = new URL(path, "https://app.test");
    expect(parsed.pathname).toBe("/api/private/dashboards/a%2Fb");
    expect(parseCanvasCardBatchIds(parsed.searchParams)).toEqual([
      "left",
      "right",
    ]);
    expect(parseCanvasCardSelection(parsed.searchParams)).toEqual(selection);
    for (const search of [
      "configVersion=2&view=data-batch",
      "configVersion=2&view=data-batch&cardId=./a",
      "configVersion=2&view=data-batch&cardId=a&cardId=a",
      "configVersion=2&view=data",
      "configVersion=1&view=data-batch&cardId=a",
      parsed.search + "&configVersion=2",
      parsed.search + "&view=data-batch",
      parsed.search +
        Array.from(
          { length: CANVAS_CARD_BATCH_LIMIT },
          (_, i) => "&cardId=next-" + i,
        ).join(""),
    ]) {
      expect(parseCanvasCardBatchIds(new URLSearchParams(search))).toBeNull();
    }
  });

  it("keeps an unset header reference out of the prefetch identity", () => {
    expect(
      canvasSavedCardRequest("a/b", "card", {
        comparison: "previous",
        filterDsl: "",
      }),
    ).toEqual({
      path: "/api/private/dashboards/a%2Fb",
      params: {
        configVersion: "2",
        view: "data",
        cardId: "card",
        comparison: "previous",
        filterDsl: "",
      },
    });
  });

  it("preserves the canonical alternate filter as distinct request identity without client reference timestamps", () => {
    const base = {
      comparison: "off",
      filterDsl: 'geo.country eq "US"',
    } as const;
    const filterDsl = 'page.path eq "/ref?kind=a&source=dashboard"';
    const withReference = canvasSavedCardRequest("abc", "card", {
      ...base,
      reference: { mode: "same", filterDsl },
    });
    expect(JSON.parse(withReference.params.reference!)).toEqual({
      mode: "same",
      filterDsl,
    });
    expect(withReference.params.filterDsl).toBe(base.filterDsl);
    expect(
      canvasSavedCardRequest("abc", "card", {
        ...base,
        reference: { mode: "previous" },
      }).params.reference,
    ).toBe('{"mode":"previous"}');
  });

  it("carries the selected grain in the saved read identity and rejects malformed or duplicate values", () => {
    const minute = canvasSavedCardRequest("abc", "card", {
      interval: "minute",
    });
    const hour = canvasSavedCardRequest("abc", "card", { interval: "hour" });
    expect(minute.params).not.toEqual(hour.params);
    expect(
      parseCanvasCardSelection(new URLSearchParams(minute.params))?.interval,
    ).toBe("minute");
    expect(
      parseCanvasCardSelection(
        new URLSearchParams("interval=day&interval=month"),
      ),
    ).toBeNull();
    expect(
      parseCanvasCardSelection(new URLSearchParams("interval=decade")),
    ).toBeNull();
  });

  it("uses the existing explicit previous-window boundary", () => {
    expect(
      previousComparisonWindow({
        preset: "custom",
        from: 10_000,
        to: 11_000,
        interval: "minute",
        timeZone: "UTC",
      }),
    ).toEqual({
      preset: "custom",
      from: 8_999,
      to: 9_999,
      interval: "minute",
      timeZone: "UTC",
    });
  });
});

describe("progressive Canvas card batch wire", () => {
  it("negotiates the NDJSON media type only when explicitly listed", () => {
    expect(CANVAS_CARD_BATCH_STREAM_TYPE).toBe("application/x-ndjson");
    expect(acceptsCanvasCardBatchStream(null)).toBe(false);
    expect(acceptsCanvasCardBatchStream("*/*")).toBe(false);
    expect(acceptsCanvasCardBatchStream("application/json")).toBe(false);
    expect(
      acceptsCanvasCardBatchStream(
        "application/json;q=0.9, Application/X-NDJSON ; q=1",
      ),
    ).toBe(true);
    expect(
      acceptsCanvasCardBatchStream("application/x-ndjson; charset=utf-8"),
    ).toBe(true);
  });

  it("round-trips items and terminal lines across arbitrary chunk boundaries", () => {
    const lines: CanvasCardBatchStreamLine<{ value: string }>[] = [
      { cardId: "fast", data: { value: "\u5feb \n multi-line" } },
      { cardId: "gone", error: { status: 404, code: "dashboard_not_found" } },
      { done: true },
    ];
    const wire = lines.map(encodeCanvasCardBatchStreamLine).join("");
    expect(wire.split("\n")).toHaveLength(4);
    for (let size = 1; size <= wire.length; size += 7) {
      const decoder = createCanvasCardBatchStreamDecoder<{ value: string }>();
      const decoded: unknown[] = [];
      for (let at = 0; at < wire.length; at += size)
        decoded.push(...decoder.push(wire.slice(at, at + size)));
      decoded.push(...decoder.end());
      expect(decoded).toEqual(lines);
    }
    const failed = createCanvasCardBatchStreamDecoder();
    expect(failed.push('\n  \n{"done":true,"error"')).toEqual([]);
    expect(failed.push(':{"status":500,"code":"request_failed"}}\r\n')).toEqual(
      [{ done: true, error: { status: 500, code: "request_failed" } }],
    );
    // A final line without a newline is still delivered at the end.
    expect(failed.push('{"done":true}')).toEqual([]);
    expect(failed.end()).toEqual([{ done: true }]);
    expect(failed.end()).toEqual([]);
  });

  it.each(['{"cardId":', "5", "null", "[]", '{"done":false}', '{"cardId":1}'])(
    "rejects a malformed stream line (%s)",
    (line) => {
      expect(() =>
        createCanvasCardBatchStreamDecoder().push(line + "\n"),
      ).toThrow(SyntaxError);
    },
  );
});

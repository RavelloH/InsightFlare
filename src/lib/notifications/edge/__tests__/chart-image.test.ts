import { describe, expect, it } from "vitest";

import { publicRoutes } from "@/lib/hono/routes/public";
import {
  MAX_CHART_VALUES,
  type NotificationChart,
  notificationChartOf,
} from "@/lib/notifications/chart";
import {
  decodeNotificationChart,
  drawNotificationChart,
  encodeNotificationChart,
  type NotificationChartShape,
  notificationChartShape,
} from "@/lib/notifications/chart-image";
import {
  handleNotificationImageRequest,
  notificationImageUrl,
} from "@/lib/notifications/edge/chart-image-endpoint";

const env = { MAIN_SECRET: "main-secret" };
const chart: NotificationChart = {
  kind: "bars",
  metric: "visitors",
  interval: "day",
  times: [1, 2, 3, 4],
  values: [50, null, 200, 0],
  level: 100,
  marks: [2],
  range: [2, 3],
};
const lines: NotificationChart = {
  kind: "lines",
  metric: "visitors",
  interval: "day",
  times: [1, 2, 3, 4],
  values: [10, 20, null, 40],
  previous: [5, null, 15, 20],
  marks: [2, 3],
  range: [1, 2],
};
const encoded = (value: unknown) =>
  btoa(JSON.stringify(value)).replaceAll("=", "");
const count = (svg: string, part: string) => svg.split(part).length - 1;

describe("a stored chart", () => {
  it("is only used when it is complete", () => {
    expect(notificationChartOf(chart)).toBe(chart);
    expect(notificationChartOf(lines)).toBe(lines);
    for (const wrong of [
      undefined,
      "chart",
      { ...chart, values: undefined },
      { ...chart, values: [1], times: [1] },
      { ...chart, kind: "pie" },
      { ...chart, interval: "minute" },
      { ...chart, timeZone: 1 },
      { ...chart, times: [1, 2] },
      { ...chart, previous: [1] },
      { ...chart, level: "high" },
      { ...chart, marks: [4] },
      { ...chart, range: [1] },
    ])
      expect(notificationChartOf(wrong)).toBeNull();
  });
});

describe("the picture of a chart", () => {
  it("only knows heights, which survive the address", () => {
    const shape = notificationChartShape(chart, "negative");
    expect(shape).toEqual({
      kind: "bars",
      tone: "negative",
      values: [250, null, 1000, 0],
      level: 500,
      marks: [2],
      range: [2, 3],
    });
    expect(decodeNotificationChart(encodeNotificationChart(shape))).toEqual(
      shape,
    );
    const second = notificationChartShape(lines, "neutral");
    expect(decodeNotificationChart(encodeNotificationChart(second))).toEqual(
      second,
    );
    // Totals would otherwise be a flat line at the top.
    expect(
      notificationChartShape(
        {
          ...lines,
          previous: undefined,
          values: [100, 110, 115, 120],
          total: true,
        },
        "positive",
      ).values,
    ).toEqual([0, 500, 750, 1000]);
    expect(
      notificationChartShape(
        { ...lines, previous: undefined, values: [0, 0, 0, 0] },
        "neutral",
      ).values,
    ).toEqual([0, 0, 0, 0]);
  });

  it("is not drawn from anything else", () => {
    const right = [0, 0, [1, 2], 0, -1, 0, 0];
    expect(decodeNotificationChart(encoded(right))).not.toBeNull();
    const change = (at: number, value: unknown) =>
      encoded(right.map((item, index) => (index === at ? value : item)));
    for (const wrong of [
      "%%%",
      encoded({}),
      encoded(right.slice(1)),
      change(0, 2),
      change(1, 9),
      change(2, "<script>"),
      change(2, [1]),
      change(2, [1, 1001]),
      change(2, Array(MAX_CHART_VALUES + 1).fill(1)),
      change(3, [1]),
      change(4, 2000),
      change(5, [2]),
      change(6, [1]),
    ])
      expect(decodeNotificationChart(wrong)).toBeNull();
  });

  it("draws bars, the change, and the level", () => {
    const svg = drawNotificationChart(
      notificationChartShape(chart, "negative"),
    );
    // The shaded time and three bars; nothing where nothing is known.
    expect(count(svg, "<rect")).toBe(4);
    expect(count(svg, 'fill="#dc2626"')).toBe(2);
    expect(count(svg, "stroke-dasharray")).toBe(1);
    expect(svg).not.toContain("<text");
    expect(svg).not.toContain("NaN");
    const plain: NotificationChartShape = {
      kind: "bars",
      tone: "warning",
      values: [1, 2],
    };
    expect(count(drawNotificationChart(plain), 'fill="#d97706"')).toBe(2);
    // A time without any data stands out from quiet bars.
    expect(
      count(
        drawNotificationChart({ ...plain, range: [1, 1] }),
        'fill="#d97706"',
      ),
    ).toBe(1);
  });

  it("draws lines with gaps, the time before, and points", () => {
    const svg = drawNotificationChart(notificationChartShape(lines, "neutral"));
    // Each has a line, and one value on its own; now with an area below.
    expect(count(svg, "stroke-dasharray")).toBe(1);
    expect(count(svg, "<path")).toBe(3);
    expect(count(svg, 'r="2"')).toBe(1);
    expect(count(svg, 'r="3"')).toBe(1);
    expect(count(svg, 'r="4"')).toBe(1);
    expect(svg).not.toContain("NaN");
  });
});

describe("the address of a picture", () => {
  const get = (url: string, source: object = env) =>
    handleNotificationImageRequest(new Request(url), source);

  it("is answered without a session and kept forever", async () => {
    const url = await notificationImageUrl(
      env,
      "https://app.test",
      chart,
      "negative",
    );
    const { pathname, search } = new URL(url!);
    expect(pathname).toBe("/api/public/notification-image");
    const response = await publicRoutes.request(
      `/notification-image${search}`,
      {},
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/svg+xml");
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(await response.text()).toBe(
      drawNotificationChart(notificationChartShape(chart, "negative")),
    );
  });

  it("is refused once anything about it was changed", async () => {
    const url = new URL(
      (await notificationImageUrl(env, "https://app.test", chart, "neutral"))!,
    );
    const other = new URL(
      (await notificationImageUrl(env, "https://app.test", lines, "neutral"))!,
    );
    const change = (key: string, value: string | null) => {
      const changed = new URL(url);
      if (value === null) changed.searchParams.delete(key);
      else changed.searchParams.set(key, value);
      return changed.href;
    };
    for (const wrong of [
      change("data", other.searchParams.get("data")),
      change("data", null),
      change("data", "a".repeat(2001)),
      change("sign", other.searchParams.get("sign")),
      change("sign", null),
      change("sign", "zz"),
      change("v", "2"),
    ]) {
      const response = await get(wrong);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect((await get(url.href)).status).toBe(200);
    expect((await get(url.href, { MAIN_SECRET: "another" })).status).toBe(404);
    expect((await get(url.href, {})).status).toBe(404);
  });

  it("does not exist without a secret, and fits the longest chart", async () => {
    expect(
      await notificationImageUrl({}, "https://app.test", chart, "neutral"),
    ).toBeNull();
    const places = [...Array(MAX_CHART_VALUES).keys()];
    const longest: NotificationChart = {
      ...chart,
      times: places,
      values: places.map((at) => 1e6 - at),
      previous: places.map((at) => 1e6 - at),
      marks: places,
    };
    expect(
      await notificationImageUrl(env, "https://app.test", longest, "neutral"),
    ).not.toBeNull();
  });

  it("refuses to sign an invalid chart", async () => {
    for (const invalid of [
      { ...lines, marks: [-1] },
      { ...lines, marks: [lines.values.length] },
      { ...chart, times: [1, 2] },
      { ...chart, values: [1] },
      { ...chart, values: [1, Number.NaN, 3, 4] },
      { ...lines, marks: [0, 0, 0, 0, 0] },
    ] as NotificationChart[]) {
      expect(
        await notificationImageUrl(env, "https://app.test", invalid, "neutral"),
      ).toBeNull();
    }
  });
});

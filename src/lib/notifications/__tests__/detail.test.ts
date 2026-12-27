import { describe, expect, it } from "vitest";

import { notificationDetail } from "@/lib/notifications/detail";
import type { NotificationMessage } from "@/lib/notifications/message";
import type { NotificationEmailPreviewType } from "@/lib/notifications/message-types";
import { notificationEmailPreviewMessage } from "@/lib/notifications/preview-data";

const reader = { locale: "en", timeZone: "UTC" } as const;
const preview = (
  type: NotificationEmailPreviewType,
  data: Record<string, unknown> = {},
): NotificationMessage => {
  const message = notificationEmailPreviewMessage(type, "en");
  return { ...message, data: { ...message.data, ...data } };
};
const show = (
  type: NotificationEmailPreviewType,
  data?: Record<string, unknown>,
) => notificationDetail(preview(type, data), reader);

describe("what a message shows", () => {
  it("compares a report with the period before", () => {
    const { lead, figures, note, picture, rankings, ruleName } = show("report");
    expect(lead).toBe("Jun 29, 2026");
    expect(figures.map(({ value, change }) => [value, change])).toEqual([
      ["1,240", { text: "+16%", direction: "positive" }],
      ["3,820", { text: "+12%", direction: "positive" }],
      ["1,510", { text: "-2%", direction: "negative" }],
    ]);
    expect(note).toContain("day before");
    expect(picture).toMatchObject({
      tone: "neutral",
      chart: { kind: "lines" },
    });
    expect(picture!.legend).toContain(picture!.dashed);
    expect(rankings[0]!.items).toEqual([
      { name: "/", value: "1,200", percent: "31%", size: 1 },
      { name: "/pricing", value: "420", percent: "11%", size: 0.35 },
    ]);
    expect(rankings[1]!.items[1]!.name).not.toBe("Direct");
    expect(ruleName).toBe("Daily traffic report");
  });

  it("starts a report with what a model wrote about it", () => {
    expect(show("report").overview).toEqual([]);
    expect(
      show("report", { overview: ["More visitors.", "", 5] }).overview,
    ).toEqual(["More visitors."]);
  });

  it("shows older reports without what they do not have", () => {
    const { lead, figures, note, picture, rankings } = show("report", {
      range: { label: "2026-06-29" },
      previous: undefined,
      chart: undefined,
      topPages: undefined,
      topReferrers: [{ visits: 3 }],
      metrics: { views: "4" },
    });
    expect(lead).toBe("2026-06-29");
    expect(figures.map(({ value }) => value)).toEqual(["0", "4", "0"]);
    expect(figures.every(({ change }) => !change)).toBe(true);
    expect([note, picture]).toEqual([null, null]);
    expect(rankings[0]).toMatchObject({ items: [] });
    expect(rankings[1]!.items[0]).toMatchObject({ percent: "", value: "3" });
    // A zone that no longer exists leaves the label.
    const { data } = preview("report");
    expect(
      show("report", {
        chart: { ...(data.chart as object), timeZone: "Mars/Base" },
        range: { ...(data.range as object), label: "Some day" },
      }).lead,
    ).toBe("Some day");
  });

  it("names the threshold and every condition of several", () => {
    const { figures, picture, conditions } = show("threshold");
    expect(figures.map(({ value }) => value)).toEqual(["1,240", ">= 1,000"]);
    expect(picture).toMatchObject({
      tone: "warning",
      dashed: "Threshold 1,000",
    });
    expect(conditions).toEqual([]);
    const window = { kind: "rolling", hours: 24 };
    const several = show("threshold", {
      conditions: [
        {
          metric: "visitors",
          window,
          operator: "<",
          target: 100,
          value: 80,
          triggered: true,
        },
        {
          metric: "views",
          window,
          target: 50,
          mode: "percent",
          change: 12,
          triggered: false,
        },
        {
          metric: "avgDuration",
          window,
          operator: "<=",
          target: -5,
          mode: "absolute",
          change: -8,
          triggered: true,
        },
        "broken",
      ],
    }).conditions;
    expect(several).toHaveLength(3);
    expect(several[2]!.text).toMatch(/: -8s <= -5s$/);
    expect(several[0]!.text).toMatch(/^Visitors · .*: 80 < 100$/);
    expect(several[0]!.met).toBe(true);
    expect(several[1]!.text).toMatch(/>= 50%$/);
    expect(several[1]!.met).toBe(false);
  });

  it("colors a change by what it means", () => {
    const grown = show("change");
    expect(grown.figures[0]!.change).toEqual({
      text: "+102%",
      direction: "positive",
    });
    expect(grown.picture).toMatchObject({ tone: "positive" });
    const { change } = show("change", { metric: "bounceRate" }).figures[0]!;
    expect(change!.direction).toBe("negative");
    expect(show("change", { change: 0 }).figures[0]!.change!.direction).toBe(
      "neutral",
    );
    const lastWeek = show("change", { compare: "same_period_last_week" });
    expect(lastWeek.picture!.dashed).not.toBe(grown.picture!.dashed);
    // Short windows stand next to each other instead of on top.
    const { data } = preview("threshold");
    expect(show("change", { chart: data.chart }).picture).not.toHaveProperty(
      "dashed",
    );
  });

  it("shows milestones and silence", () => {
    expect(show("milestone")).toMatchObject({
      figures: [{ value: "50,000" }, { value: "50,240" }],
      picture: { tone: "positive", chart: { total: true } },
    });
    const silence = show("health");
    expect(silence.figures[0]!.value).toContain("2026");
    expect(silence.picture).toMatchObject({ tone: "negative" });
    expect(
      show("health", { lastSeenAt: null, chart: undefined }),
    ).toMatchObject({ figures: [{ value: "Never" }], picture: null });
  });

  it("has a picture for each insight that came with its days", () => {
    const { insights, lead } = show("insight");
    expect(lead).toBeNull();
    expect(insights).toHaveLength(1);
    // The title names it, unless it counts others that were left out.
    expect(insights[0]!.site).toBeNull();
    expect(show("insight", { siteCount: 2 }).insights[0]!.site).toBe(
      "example.com",
    );
    const [now, up, down] = insights[0]!.items;
    expect(now).toMatchObject({
      title: "Visitors: sudden rise",
      numbers: "912 in 3 h, usually about 214",
      picture: {
        tone: "positive",
        chart: { interval: "hour", timeZone: "UTC", marks: [21, 22, 23] },
      },
    });
    expect(up).toMatchObject({ direction: "positive", change: "+160%" });
    expect(up!.picture!.formatValue(1234)).toBe("1,234");
    expect(down!.picture).toMatchObject({
      tone: "negative",
      chart: { marks: [26, 27, 28, 29] },
    });
    const { data } = preview("insight");
    const [, first] = data.insights as { series: unknown }[];
    expect(
      show("insight", { insights: [{ ...first, series: undefined }] })
        .insights[0]!.items[0],
    ).not.toHaveProperty("picture");
  });

  it("falls back to the words that were saved", () => {
    const saved = {
      title: "Saved title",
      summary: "Saved summary",
      bodyText: "Saved text",
    };
    for (const type of ["system", "insight"] as const)
      expect(
        notificationDetail(
          { ...preview("test"), ...saved, type, data: {} },
          reader,
        ),
      ).toMatchObject({ lead: "Saved text", figures: [], ruleName: null });
    expect(show("test")).toMatchObject({ figures: [], picture: null });
  });

  it("writes times in the zone of the rule, or else of the reader", () => {
    const at = (timeZone?: string) =>
      notificationDetail(preview("threshold"), { locale: "en", timeZone })
        .picture!;
    expect(at("Asia/Tokyo").chart.timeZone).toBe("Asia/Tokyo");
    expect(at().chart.timeZone).toBe("UTC");
    expect(at("Asia/Tokyo").from).not.toBe(at().from);
    expect(
      notificationDetail(preview("report"), {
        locale: "en",
        timeZone: "Asia/Tokyo",
      }).picture!.chart.timeZone,
    ).toBe("UTC");
  });
});

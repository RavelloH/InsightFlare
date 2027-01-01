import { describe, expect, it } from "vitest";

import {
  canvasAutoValueDisplay,
  canvasCellText,
  canvasValueContent,
  canvasValueDisplay,
  presentCategory,
} from "@/components/dashboard/custom-dashboards/category-labels";
import type { DatasetColumn, DatasetValue } from "@/lib/analytics/dataset";
import {
  type CanvasValueDisplay,
  presetVisualizationSchema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { CanvasBoundField } from "@/lib/custom-dashboards/query/canvas-view-model";
import { getMessages } from "@/lib/i18n/messages";
import { loadRuntimeMessages } from "@/lib/i18n/runtime-messages";

const present = (display: CanvasValueDisplay, raw: string) =>
  presentCategory(display, raw, "zh", getMessages("zh"));

const column = (
  dimensionIdentity: string | undefined,
  role: DatasetColumn["role"] = "dimension",
  type: DatasetColumn["type"] = "string",
) => ({ id: "c", role, type, dimensionIdentity }) as DatasetColumn;

describe("automatic value display", () => {
  it("reads a fixed report's dimension and an Explore field's", () => {
    expect(canvasAutoValueDisplay(column("geo.country"))).toBe("country");
    expect(canvasAutoValueDisplay(column("page.entry"))).toBe("path");
    expect(
      canvasAutoValueDisplay(column(JSON.stringify(["visit", "referrerHost"]))),
    ).toBe("domain");
    expect(
      canvasAutoValueDisplay(column(JSON.stringify(["visit", "os"]))),
    ).toBe("os");
    expect(
      canvasAutoValueDisplay(column(JSON.stringify(["event", "key"]))),
    ).toBe("event");
  });

  it("keeps report roles, properties, numbers and measures plain", () => {
    for (const identity of [
      "funnel-step",
      "display-label",
      "site",
      JSON.stringify(["property", "plan", "string"]),
      JSON.stringify(["visit", "utmSource"]),
      "[not json",
      undefined,
    ])
      expect(canvasAutoValueDisplay(column(identity)), identity).toBe("plain");
    expect(canvasAutoValueDisplay(column("geo.country", "measure"))).toBe(
      "plain",
    );
    expect(
      canvasAutoValueDisplay(column("geo.country", "dimension", "integer")),
    ).toBe("plain");
  });

  it("lets the card choose, for text fields only", () => {
    const field = (type: DatasetColumn["type"] = "string") =>
      ({
        ref: { datasetId: "d", fieldId: "c" },
        column: column(
          JSON.stringify(["property", "cc", "string"]),
          "dimension",
          type,
        ),
      }) as CanvasBoundField;
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      overrides: [
        {
          ref: { datasetId: "d", fieldId: "c" },
          style: { valueDisplay: "country" },
        },
      ],
    });
    expect(canvasValueDisplay(field(), visual)).toBe("country");
    expect(canvasValueDisplay(field("integer"), visual)).toBe("plain");
    expect(canvasValueDisplay(field(), { ...visual, overrides: [] })).toBe(
      "plain",
    );
  });
});

describe("records that leave a property out", () => {
  const visual = presetVisualizationSchema.parse({
    mode: "preset",
    presetId: "table",
    presetVersion: 1,
  });
  const text = (identity: string[], cell: DatasetValue) =>
    canvasCellText(
      {
        ref: { datasetId: "d", fieldId: "c" },
        column: column(JSON.stringify(identity)),
        dataset: { columns: [] },
      } as unknown as CanvasBoundField,
      cell,
      "zh",
      visual,
    );

  it("are named, and told apart by how they do it", async () => {
    await loadRuntimeMessages("zh");
    const reason = ["property", "/reason", "string"];
    expect(text(reason, { kind: "missing" })).toBe("未填写");
    expect(text(reason, { kind: "null" })).toBe("未填写（null）");
    expect(text(reason, { kind: "value", value: "" })).toBe("未填写（空文字）");
    expect(text(reason, { kind: "value", value: "late" })).toBe("late");
    // What a visit lacks was not for the event to fill in.
    expect(text(["visit", "utmSource"], { kind: "missing" })).toBeUndefined();
    // Nor is empty text read as a site or a country.
    const site = {
      ref: { datasetId: "d", fieldId: "c" },
      column: column(JSON.stringify(["property", "/site", "string"])),
      dataset: { columns: [] as DatasetColumn[] },
    } as unknown as CanvasBoundField;
    const domains = presetVisualizationSchema.parse({
      ...visual,
      overrides: [{ ref: site.ref, style: { valueDisplay: "domain" } }],
    });
    const content = (value: string) => {
      const cell: DatasetValue = { kind: "value", value };
      return canvasValueContent(
        site,
        { key: [cell], values: { c: cell } },
        "zh",
        domains,
      );
    };
    expect(content("")).toBeUndefined();
    expect(content("example.com")).toBeDefined();
  });
});

describe("category labels", () => {
  it("translates channels and countries, with their icons", () => {
    const channel = present("channel", "organic_search");
    expect(channel.label).toBe(
      getMessages("zh").overview.channelLabels.organic_search,
    );
    expect(channel.icon).toBeTruthy();
    const country = present("country", "JP");
    expect(country.label).toBe("日本");
    expect(country.icon).toBeTruthy();
  });

  it("names an event without its kind prefix", () => {
    expect(present("event", "system:#form_start").label).toBe("#form_start");
    expect(present("event", "custom:view_item").label).toBe("view_item");
  });

  it("decodes paths into the mono face and keeps plain values as they are", () => {
    const path = present("path", "/%E6%96%87");
    expect(path.label).toBe("/文");
    expect(path.mono).toBe(true);
    expect(present("plain", "")).toMatchObject({ label: "", icon: null });
    expect(present("mono", "signup")).toMatchObject({
      label: "signup",
      mono: true,
    });
  });
});

describe("geo category labels", () => {
  it("reads region keys like the overview, with the country translated", () => {
    const region = present("region", "US::CA::California");
    expect(region.label).toBe("美国 > California");
    expect(region.node).toBeTruthy();
    expect(region.mono).toBe(false);
  });

  it("reads city keys like the overview instead of showing the raw key", () => {
    const city = present("city", "GB::ENG::England::London");
    expect(city.label).not.toContain("::");
    expect(city.label).toContain("英国");
    expect(city.node).toBeTruthy();
  });

  it("distinguishes locales in language rankings without merging visitor counts", () => {
    expect(present("language", "en-US").label).toBe("英语 (en-US)");
    expect(present("language", "en_GB").label).toBe("英语 (en-GB)");
    expect(present("language", "en").label).toBe("英语");
  });

  it("names time zones in the reader's language with their offset", () => {
    const zone = present("timezone", "Asia/Tokyo");
    expect(zone.label).not.toBe("Asia/Tokyo");
    expect(zone.label).toContain("日本标准时间");
    expect(zone.label).toContain("UTC+09:00");
  });
});

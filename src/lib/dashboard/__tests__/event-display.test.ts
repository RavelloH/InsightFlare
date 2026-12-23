// @vitest-environment node
import { describe, expect, it } from "vitest";

import { projectCategory } from "@/lib/custom-dashboards/query/category";
import { normalizeOverviewRows } from "@/lib/dashboard/client/utils";
import {
  eventAddressName,
  eventAddressParams,
  eventDisplayLabel,
} from "@/lib/dashboard/event-display";

const rows = [
  {
    key: "custom:@purchase",
    value: "@purchase",
    label: "@purchase",
    kind: "custom",
    eventKey: "custom:@purchase",
    views: 2,
    sessions: 1,
    visitors: 1,
  },
  {
    key: "system:@purchase",
    value: "@purchase",
    label: "@purchase",
    kind: "business",
    eventKey: "system:@purchase",
    views: 3,
    sessions: 0,
    visitors: 0,
  },
];

describe("event identity display", () => {
  it("marks system events and leaves ordinary names plain", () => {
    expect(eventDisplayLabel("click", "custom")).toBe("click");
    expect(eventDisplayLabel("click")).toBe("click");
    expect(eventDisplayLabel("@purchase", "business")).toBe(
      "@purchase (business)",
    );
  });

  it.each([
    ["system:#404", "#404", { eventKey: "system:#404" }],
    ["#404", "#404", { eventName: "#404" }],
    ["signup", "signup", { eventName: "signup" }],
    // Unregistered keys stay ordinary names, including one a site chose itself.
    ["system:#unknown", "system:#unknown", { eventName: "system:#unknown" }],
    ["custom:signup", "custom:signup", { eventName: "custom:signup" }],
  ])("opens %s in the generic event detail", (address, name, params) => {
    expect(eventAddressName(address)).toBe(name);
    expect(eventAddressParams(address)).toEqual(params);
  });

  it("keeps kind and eventKey through row normalization", () => {
    const normalized = normalizeOverviewRows(rows);
    expect(normalized.map((row) => [row.kind, row.eventKey])).toEqual([
      ["custom", "custom:@purchase"],
      ["business", "system:@purchase"],
    ]);
  });

  it("shows plain names, never the identity prefix, in category series", () => {
    const series = projectCategory(
      "event.name",
      "event.count",
      normalizeOverviewRows(rows),
      false,
    );
    expect(series?.items.map((item) => item.label)).toEqual([
      "@purchase",
      "@purchase (business)",
    ]);
    // The stable key stays distinct for alignment; labels never expose it.
    expect(new Set(series?.items.map((item) => item.key)).size).toBe(2);
    expect(
      series?.items.some((item) => /^(custom|system):/.test(item.label)),
    ).toBe(false);
  });
});

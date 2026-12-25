import { describe, expect, it } from "vitest";

import {
  groupSiteSections,
  type SiteNavigationSection,
} from "./site-navigation";

const pages = (...keys: SiteNavigationSection[]) =>
  keys.map((key) => ({ key, href: `/site/${key}` }));
const ALL = pages(
  "overview",
  "insights",
  "realtime",
  "pages",
  "referrers",
  "campaigns",
  "attribution",
  "sessions",
  "paths",
  "visitors",
  "events",
  "funnels",
  "goals",
  "revenue",
  "retention",
  "geo",
  "devices",
  "browsers",
  "performance",
  "settings",
);

describe("site navigation groups", () => {
  it("opens the first page of a group and lists the others", () => {
    const { tabs, pages: row, group } = groupSiteSections(ALL, "geo");
    expect(tabs.map(({ key, href }) => [key, href])).toEqual([
      ["overview", "/site/overview"],
      ["insights", "/site/insights"],
      ["realtime", "/site/realtime"],
      ["traffic", "/site/pages"],
      ["audience", "/site/visitors"],
      ["events", "/site/events"],
      ["conversions", "/site/funnels"],
      ["performance", "/site/performance"],
      ["settings", "/site/settings"],
    ]);
    expect(tabs.filter((tab) => tab.active).map((tab) => tab.key)).toEqual([
      "audience",
    ]);
    expect(group).toBe("audience");
    expect(row.map((page) => page.key)).toEqual([
      "visitors",
      "sessions",
      "paths",
      "retention",
      "geo",
      "devices",
      "browsers",
    ]);
  });

  it("reaches every page and shows one active group for each", () => {
    for (const { key } of ALL) {
      const { tabs, pages: row } = groupSiteSections(ALL, key);
      expect(tabs.filter((tab) => tab.active)).toHaveLength(1);
      if (row.length) expect(row.map((page) => page.key)).toContain(key);
      else expect(tabs.find((tab) => tab.active)!.key).toBe(key);
    }
  });

  it("only offers what a public link contains", () => {
    const shared = pages("overview", "pages", "retention", "geo");
    const { tabs, pages: row } = groupSiteSections(shared, "geo");
    expect(tabs.map(({ key, href }) => [key, href])).toEqual([
      ["overview", "/site/overview"],
      ["traffic", "/site/pages"],
      ["audience", "/site/retention"],
    ]);
    expect(row.map((page) => page.key)).toEqual(["retention", "geo"]);
    expect(groupSiteSections(shared, "pages").pages).toEqual([]);
  });

  it("marks nothing for an unknown page", () => {
    const { tabs, pages: row } = groupSiteSections(ALL, "unknown");
    expect(tabs.some((tab) => tab.active)).toBe(false);
    expect(row).toEqual([]);
  });
});

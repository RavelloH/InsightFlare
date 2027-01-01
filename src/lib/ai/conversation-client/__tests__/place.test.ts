import { describe, expect, it } from "vitest";

import { dashboardIdOf, placeOf } from "@/lib/ai/conversation-client/place";
import { ConversationPlaceSchema } from "@/lib/ai/conversations";

const at = (path: string, dashboard?: Parameters<typeof placeOf>[2]) => {
  const { pathname, searchParams } = new URL(path, "https://x.test/en/app/");
  const place = placeOf(pathname, searchParams, dashboard);
  if (place) expect(ConversationPlaceSchema.parse(place)).toEqual(place);
  return place;
};

describe("placeOf", () => {
  it.each([
    "acme",
    "acme/shop",
    "acme/shop/settings",
    "conversations/c1",
    "acme/dashboards/new",
    "acme/shop/unknown",
  ])("says nothing about %s", (path) => {
    expect(at(path)).toBeNull();
  });

  it("names what a report shows", () => {
    expect(at("acme/shop/browsers")).toEqual({ page: "browsers" });
    expect(at("acme/shop/pages?pagePath=%2Fpricing&range=7d")).toEqual({
      page: "pages",
      item: { kind: "page", name: "/pricing" },
    });
    expect(at("acme/shop/events?detail=signup")).toEqual({
      page: "events",
      item: { kind: "event", name: "signup" },
    });
    expect(at("acme/shop/goals?detail=g1")).toEqual({
      page: "goals",
      item: { kind: "goal", name: "g1" },
    });
    expect(at("acme/shop/geo?location=US")).toEqual({
      page: "geo",
      item: { kind: "country", name: "US" },
    });
  });

  it("names a region or a city with its country", () => {
    expect(at("acme/shop/geo?location=US::CA::California")).toEqual({
      page: "geo",
      item: { kind: "region", name: "California", country: "US" },
    });
  });

  it("does not name visitors, sessions and orders", () => {
    for (const page of ["visitors", "sessions", "revenue"] as const)
      expect(at(`acme/shop/${page}?detail=secret`)).toEqual({ page });
  });

  it("has the settings that change the numbers, and no others", () => {
    expect(
      at("acme/shop/attribution?conversion=goal:g1&model=linear&tab=x"),
    ).toEqual({
      page: "attribution",
      settings: [
        { name: "conversion", value: "goal:g1" },
        { name: "model", value: "linear" },
      ],
    });
    expect(at("acme/shop/paths?start=page%3A%2F&model=linear")).toEqual({
      page: "paths",
      settings: [{ name: "start", value: "page:/" }],
    });
    expect(at(`acme/shop/paths?start=${"x".repeat(600)}`)).toEqual({
      page: "paths",
    });
  });

  it("names a dashboard and its cards once they are read", () => {
    for (const path of ["dashboards/d1", "acme/dashboards/d1"]) {
      expect(dashboardIdOf(`/en/app/${path}`)).toBe("d1");
      expect(at(path)).toBeNull();
      expect(at(path, { name: "Sales", cards: ["Orders", ""] })).toEqual({
        page: "dashboard",
        item: { kind: "dashboard", name: "Sales" },
        cards: ["Orders"],
      });
    }
    expect(at("dashboards/d1", { name: "Sales", cards: [] })).toEqual({
      page: "dashboard",
      item: { kind: "dashboard", name: "Sales" },
    });
  });
});

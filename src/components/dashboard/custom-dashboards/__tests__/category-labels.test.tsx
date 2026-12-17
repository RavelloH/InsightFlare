import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import {
  type CategoryPresentation,
  useCategoryPresentation,
} from "@/components/dashboard/custom-dashboards/category-labels";
import { getMessages } from "@/lib/i18n/messages";

function present(dimension: string, raw: string): CategoryPresentation {
  const messages = getMessages("zh");
  let result: CategoryPresentation | null = null;
  function Probe() {
    result = useCategoryPresentation(dimension, "zh", messages)(raw);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  act(() => root.unmount());
  if (!result) throw new Error("hook did not render");
  return result;
}

describe("geo category labels", () => {
  it("reads region keys like the overview, with the country translated", () => {
    const region = present("geo.region", "US::CA::California");
    expect(region.label).toBe("美国 > California");
    expect(region.node).toBeTruthy();
    expect(region.mono).toBe(false);
  });

  it("reads city keys like the overview instead of showing the raw key", () => {
    const city = present("geo.city", "GB::ENG::England::London");
    expect(city.label).not.toContain("::");
    expect(city.label).toContain("英国");
    expect(city.node).toBeTruthy();
  });

  it("names time zones in the reader's language with their offset", () => {
    const zone = present("geo.timezone", "Asia/Tokyo");
    expect(zone.label).not.toBe("Asia/Tokyo");
    expect(zone.label).toContain("日本标准时间");
    expect(zone.label).toContain("UTC+09:00");
  });
});

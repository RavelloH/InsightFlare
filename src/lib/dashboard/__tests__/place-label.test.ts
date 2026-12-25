import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as GeoTranslation from "@/lib/dashboard/geo-translation";
import { resolveGeoStateTranslation } from "@/lib/dashboard/geo-translation";
import {
  localizedPlaceLabel,
  type PlaceParts,
} from "@/lib/dashboard/place-label";

vi.mock("@/lib/dashboard/geo-translation", async (importOriginal) => ({
  ...(await importOriginal<typeof GeoTranslation>()),
  resolveGeoStateTranslation: vi.fn(),
}));

const translate = vi.mocked(resolveGeoStateTranslation);
const translated = (changes: object) =>
  translate.mockResolvedValue({
    bundle: null,
    regionMatchesCountry: false,
    localityMatchesCountry: false,
    ...changes,
  } as never);
const guangdong: PlaceParts = {
  countryLabel: "中国",
  countryCode: "CN",
  stateCode: "GD",
  regionLabel: "Guangdong",
  hideRegion: false,
};
const shenzhen: PlaceParts = {
  ...guangdong,
  cityLabel: "Shenzhen",
  cityNameDefault: "Shenzhen",
  hideCity: false,
};

describe("place names in sentences", () => {
  beforeEach(() => {
    translate.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("translates a region and names its country", async () => {
    translated({ bundle: { stateName: "广东省", cities: [] } });
    expect(await localizedPlaceLabel("zh", guangdong, "未知")).toBe(
      "广东省 (中国)",
    );
    expect(await localizedPlaceLabel("zh", shenzhen, "未知")).toBe(
      "Shenzhen (广东省, 中国)",
    );
  });

  it("asks for no translation where none is needed", async () => {
    const english = { ...shenzhen, countryLabel: "China" };
    expect(await localizedPlaceLabel("en", english, "Unknown")).toBe(
      "Shenzhen (Guangdong, China)",
    );
    expect(
      await localizedPlaceLabel(
        "zh",
        { ...guangdong, hideRegion: true },
        "未知",
      ),
    ).toBe("未知 (中国)");
    expect(translate).not.toHaveBeenCalled();
  });

  it("tells an unknown city from its region", async () => {
    const place = { ...shenzhen, cityLabel: "Unknown", hideCity: true };
    expect(await localizedPlaceLabel("en", place, "Unknown")).toBe(
      "Unknown (Guangdong, 中国)",
    );
  });

  it("does not repeat a region that is the country", async () => {
    translated({ regionMatchesCountry: true });
    expect(await localizedPlaceLabel("zh", guangdong, "未知")).toBe("中国");
    expect(
      await localizedPlaceLabel(
        "en",
        {
          ...shenzhen,
          countryLabel: "Singapore",
          regionLabel: "Singapore",
          cityLabel: "Singapore",
        },
        "Unknown",
      ),
    ).toBe("Singapore");
  });

  it("falls back to the untranslated name when translation fails or is slow", async () => {
    translate.mockRejectedValue(new Error("offline"));
    expect(await localizedPlaceLabel("zh", guangdong, "未知")).toBe(
      "Guangdong (中国)",
    );

    vi.useFakeTimers();
    translate.mockReturnValue(new Promise(() => {}));
    const label = localizedPlaceLabel("zh", guangdong, "未知");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await label).toBe("Guangdong (中国)");
  });
});

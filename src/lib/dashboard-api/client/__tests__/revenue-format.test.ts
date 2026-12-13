import { describe, expect, it } from "vitest";

import {
  formatMinorAmount,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";

describe("revenue formatting", () => {
  it.each([
    ["19900", 2, "en", "199.00"],
    ["5", 2, "en", "0.05"],
    ["-1", 2, "en", "-0.01"],
    ["0", 2, "en", "0.00"],
    ["500", 0, "en", "500"],
    ["1234567", 3, "en", "1,234.567"],
    ["123456789", null, "en", "123,456,789"],
    ["18014398509481983", 2, "en", "180,143,985,094,819.83"],
    ["123456", 2, "de", "1.234,56"],
    ["not-a-number", 2, "en", "not-a-number"],
  ])("%s with exponent %s in %s", (minor, exponent, locale, expected) => {
    expect(formatMinorAmount(minor, exponent, locale)).toBe(expected);
  });

  it("formats ratios and missing values", () => {
    expect(formatRatio(0.499749, "en")).toBe("49.97%");
    expect(formatRatio(1.5, "en")).toBe("150%");
    expect(formatRatio(null, "en")).toBe("—");
  });
});

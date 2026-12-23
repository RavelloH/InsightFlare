import { describe, expect, it } from "vitest";

import {
  analyticsFilterRegistry,
  attachFilterScopePreference,
  filterScopePreferenceFromDocument,
  formatFilterDsl,
  parseFilterDsl,
} from "@/lib/filter-contract";
import { revenueRowActive, withRevenueRow } from "@/lib/revenue/filters";

const parse = (dsl: string) => parseFilterDsl(dsl, analyticsFilterRegistry);
const EMPTY = { version: 1, root: null } as const;

describe("revenue row filters", () => {
  it("adds, replaces and removes one value and keeps other conditions", () => {
    const paths = parse('page.path eq "/checkout"');
    const renewal = withRevenueRow(paths, "kind", "renewal");
    expect(revenueRowActive(renewal, "kind", "renewal")).toBe(true);
    expect(revenueRowActive(renewal, "kind", "")).toBe(false);
    const unclassified = withRevenueRow(renewal, "kind", "");
    expect(revenueRowActive(unclassified, "kind", "")).toBe(true);
    expect(revenueRowActive(unclassified, "kind", "renewal")).toBe(false);
    expect(formatFilterDsl(withRevenueRow(unclassified, "kind", null))).toBe(
      formatFilterDsl(paths),
    );
    // The filter stores countries in lower case.
    const country = withRevenueRow(paths, "country", "DE");
    expect(revenueRowActive(country, "country", "DE")).toBe(true);
  });

  it("asks for a visit with direct traffic and drops that condition again", () => {
    const direct = withRevenueRow(EMPTY, "channel", "direct");
    expect(revenueRowActive(direct, "channel", "direct")).toBe(true);
    expect(
      revenueRowActive(
        parse('traffic.channel eq "direct"'),
        "channel",
        "direct",
      ),
    ).toBe(false);
    const email = withRevenueRow(direct, "channel", "email");
    expect(email.root).toMatchObject({ kind: "condition", value: "email" });
    expect(withRevenueRow(direct, "channel", null).root).toBeNull();
  });

  it("keeps alternatives and the scope", () => {
    const either = attachFilterScopePreference(
      parse('geo.country eq "DE" OR geo.country eq "FR"'),
      "visitor",
    );
    expect(revenueRowActive(either, "country", "DE")).toBe(false);
    const both = withRevenueRow(either, "device", "mobile");
    expect(filterScopePreferenceFromDocument(both)).toBe("visitor");
    expect(revenueRowActive(both, "device", "mobile")).toBe(true);
    expect(withRevenueRow(both, "device", null).root).toMatchObject({
      operator: "in",
      value: ["de", "fr"],
    });
  });
});

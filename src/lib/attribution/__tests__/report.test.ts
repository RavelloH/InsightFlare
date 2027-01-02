import { describe, expect, it } from "vitest";

import {
  ATTRIBUTION_MODELS,
  type AttributionModel,
  type AttributionTotals,
  type AttributionValueCredits,
  buildAttributionReport,
} from "@/lib/attribution/report";
import { projectAttributionReport } from "@/lib/attribution/results";

type PartialCredit = Partial<
  Record<
    AttributionModel,
    {
      readonly conversions: number;
      readonly gross?: bigint;
      readonly refunds?: bigint;
    }
  >
>;

function makeCredit(
  value: string | null,
  overrides: PartialCredit,
  currency: string | null = "USD",
): AttributionValueCredits {
  return {
    currency,
    value,
    bucket: 0,
    models: Object.fromEntries(
      ATTRIBUTION_MODELS.map((model) => {
        const entry = overrides[model];
        return [
          model,
          {
            conversions: entry?.conversions ?? 0,
            gross: entry?.gross ?? 0n,
            refunds: entry?.refunds ?? 0n,
          },
        ];
      }),
    ) as AttributionValueCredits["models"],
  };
}

function makeTotals(
  overrides: Partial<AttributionTotals> = {},
): AttributionTotals {
  return {
    currency: "USD",
    conversions: 10,
    visitors: 10,
    attributed: 10,
    gross: 10_000n,
    refunds: 0n,
    touches: 20,
    delayMs: 10_000,
    ...overrides,
  };
}

describe("buildAttributionReport", () => {
  it("scopes single-model ranking and other aggregation to requested models (limit 2)", () => {
    const credits: AttributionValueCredits[] = [
      // Dominates unrequested models, zero credit in `last`.
      makeCredit("first-a.example", {
        first: { conversions: 6, gross: 6_000n },
        last_non_direct: { conversions: 6, gross: 6_000n },
        linear: { conversions: 3, gross: 3_000n },
      }),
      makeCredit("first-b.example", {
        first: { conversions: 4, gross: 4_000n },
        last_non_direct: { conversions: 4, gross: 4_000n },
        linear: { conversions: 2, gross: 2_000n },
      }),
      // Credited under `last` (10 conversions, $100.00 total across 5 referrers).
      makeCredit("last-1.example", {
        last: { conversions: 3, gross: 3_000n },
        linear: { conversions: 1.5, gross: 1_500n },
      }),
      makeCredit("last-2.example", {
        last: { conversions: 3, gross: 3_000n },
        linear: { conversions: 1.5, gross: 1_500n },
      }),
      makeCredit("last-3.example", {
        last: { conversions: 2, gross: 2_000n },
        linear: { conversions: 1, gross: 1_000n },
      }),
      makeCredit("last-4.example", {
        last: { conversions: 1, gross: 1_000n },
        linear: { conversions: 0.5, gross: 500n },
      }),
      makeCredit("last-5.example", {
        last: { conversions: 1, gross: 1_000n },
        linear: { conversions: 0.5, gross: 500n },
      }),
    ];

    const report = buildAttributionReport(
      [makeTotals()],
      credits,
      null,
      2,
      undefined,
      ["last"],
    );
    const projected = projectAttributionReport(report, ["last"]);
    const group = projected.data.groups[0]!;

    expect(group.items).toEqual([
      {
        value: "last-1.example",
        credits: {
          last: {
            conversions: 3,
            grossMinor: "3000",
            refundsMinor: "0",
            netMinor: "3000",
          },
        },
      },
      {
        value: "last-2.example",
        credits: {
          last: {
            conversions: 3,
            grossMinor: "3000",
            refundsMinor: "0",
            netMinor: "3000",
          },
        },
      },
    ]);
    expect(group.other).toEqual({
      values: 3,
      credits: {
        last: {
          conversions: 4,
          grossMinor: "4000",
          refundsMinor: "0",
          netMinor: "4000",
        },
      },
    });
  });

  it("caps scoped reports strictly to limit instead of a 3-metric union (limit 1)", () => {
    const credits: AttributionValueCredits[] = [
      makeCredit("conv.example", {
        last: { conversions: 5, gross: 500n, refunds: 0n },
      }),
      makeCredit("gross.example", {
        last: { conversions: 2, gross: 5_000n, refunds: 4_800n },
      }),
      makeCredit("net.example", {
        last: { conversions: 1, gross: 3_000n, refunds: 0n },
      }),
    ];
    const totals = makeTotals({
      conversions: 8,
      visitors: 8,
      attributed: 8,
      gross: 8_500n,
      refunds: 4_800n,
    });

    const scoped = buildAttributionReport(
      [totals],
      credits,
      null,
      1,
      undefined,
      ["last"],
    );
    const projected = projectAttributionReport(scoped, ["last"]);
    const group = projected.data.groups[0]!;

    expect(group.items).toEqual([
      {
        value: "conv.example",
        credits: {
          last: {
            conversions: 5,
            grossMinor: "500",
            refundsMinor: "0",
            netMinor: "500",
          },
        },
      },
    ]);
    expect(group.other).toEqual({
      values: 2,
      credits: {
        last: {
          conversions: 3,
          grossMinor: "8000",
          refundsMinor: "4800",
          netMinor: "3200",
        },
      },
    });

    // Unscoped callers (dashboard/demo) preserve the 3-metric union behavior.
    const unscoped = buildAttributionReport([totals], credits, null, 1);
    expect(unscoped.groups[0]!.items.map((item) => item.value)).toEqual([
      "conv.example",
      "gross.example",
      "net.example",
    ]);
    expect(unscoped.groups[0]!.other).toBeNull();
  });

  it("ranks multi-model requests by primary model, then max across requested models, then value", () => {
    const credits: AttributionValueCredits[] = [
      // Unrequested-only value must not appear in items or inflate other.
      makeCredit("unrequested.example", {
        first: { conversions: 100, gross: 100_000n },
      }),
      // Zero in primary model (`last_non_direct`), positive in secondary (`last`).
      makeCredit("secondary-high.example", {
        last: { conversions: 4, gross: 400n },
      }),
      makeCredit("secondary-low.example", {
        last: { conversions: 1, gross: 100n },
      }),
      // Tied on primary model (`2`), broken by max across requested models.
      makeCredit("tie-max-high.example", {
        last_non_direct: { conversions: 2, gross: 200n },
        last: { conversions: 5, gross: 500n },
      }),
      // Tied on primary (`2`) and max (`2`), broken alphabetically by value.
      makeCredit("tie-alpha-b.example", {
        last_non_direct: { conversions: 2, gross: 200n },
        last: { conversions: 2, gross: 200n },
      }),
      makeCredit("tie-alpha-a.example", {
        last_non_direct: { conversions: 2, gross: 200n },
        last: { conversions: 2, gross: 200n },
      }),
    ];
    const totals = makeTotals({
      conversions: 14,
      visitors: 14,
      attributed: 14,
      gross: 1_400n,
    });

    const report = buildAttributionReport(
      [totals],
      credits,
      null,
      4,
      undefined,
      ["last_non_direct", "last"],
    );
    const projected = projectAttributionReport(report, [
      "last_non_direct",
      "last",
    ]);
    const group = projected.data.groups[0]!;

    expect(group.items.map((item) => item.value)).toEqual([
      "tie-max-high.example",
      "tie-alpha-a.example",
      "tie-alpha-b.example",
      "secondary-high.example",
    ]);
    expect(group.other).toEqual({
      values: 1,
      credits: {
        last_non_direct: {
          conversions: 0,
          grossMinor: "0",
          refundsMinor: "0",
          netMinor: "0",
        },
        last: {
          conversions: 1,
          grossMinor: "100",
          refundsMinor: "0",
          netMinor: "100",
        },
      },
    });
  });

  it("does not create a zero-credit other row when only unrequested-model values remain", () => {
    const credits: AttributionValueCredits[] = [
      makeCredit("credited.example", {
        last: { conversions: 2, gross: 200n },
      }),
      makeCredit("other-model-only.example", {
        first: { conversions: 10, gross: 1_000n },
      }),
    ];
    const report = buildAttributionReport(
      [makeTotals({ conversions: 2, visitors: 2, attributed: 2, gross: 200n })],
      credits,
      null,
      5,
      undefined,
      ["last"],
    );
    const projected = projectAttributionReport(report, ["last"]);
    expect(projected.data.groups[0]!.items.map((item) => item.value)).toEqual([
      "credited.example",
    ]);
    expect(projected.data.groups[0]!.other).toBeNull();
  });

  it("excludes unattributed null rows from the limit cap", () => {
    const credits: AttributionValueCredits[] = [
      makeCredit("top.example", {
        last: { conversions: 3, gross: 300n },
      }),
      makeCredit("rest.example", {
        last: { conversions: 1, gross: 100n },
      }),
      makeCredit(null, {
        last: { conversions: 2, gross: 200n },
      }),
    ];
    const report = buildAttributionReport(
      [makeTotals({ conversions: 6, visitors: 6, attributed: 4, gross: 600n })],
      credits,
      null,
      1,
      undefined,
      ["last"],
    );
    const projected = projectAttributionReport(report, ["last"]);
    const group = projected.data.groups[0]!;

    expect(group.items).toEqual([
      {
        value: "top.example",
        credits: {
          last: {
            conversions: 3,
            grossMinor: "300",
            refundsMinor: "0",
            netMinor: "300",
          },
        },
      },
    ]);
    expect(group.other).toEqual({
      values: 1,
      credits: {
        last: {
          conversions: 1,
          grossMinor: "100",
          refundsMinor: "0",
          netMinor: "100",
        },
      },
    });
    expect(group.unattributed).toEqual({
      credits: {
        last: {
          conversions: 2,
          grossMinor: "200",
          refundsMinor: "0",
          netMinor: "200",
        },
      },
    });
  });
});

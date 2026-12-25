import { describe, expect, it } from "vitest";

import type { AttributionPathReport } from "@/lib/attribution/paths";
import {
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_MODELS,
  type AttributionReport,
} from "@/lib/attribution/report";
import {
  generateDemoAttributionPaths,
  generateDemoAttributionReport,
} from "@/lib/demo/realtime/attribution";
import { generateDemoRevenueReport } from "@/lib/demo/realtime/revenue";
import type { RevenueReport } from "@/lib/revenue/report";

const SITE = "demo-site-002";
const to = Date.UTC(2026, 7, 20);
const params = { from: to - 14 * 86_400_000, to };

const read = (extra: Record<string, string | number> = {}) => {
  const response = generateDemoAttributionReport(SITE, {
    ...params,
    ...extra,
  }) as { ok: boolean; data: AttributionReport };
  expect(response.ok).toBe(true);
  return response.data;
};

describe("demo conversion paths", () => {
  const readPaths = (extra: Record<string, string | number> = {}) =>
    (
      generateDemoAttributionPaths(SITE, { ...params, ...extra }) as {
        data: AttributionPathReport;
      }
    ).data;

  it("has the conversions of the attribution report", () => {
    const { groups } = readPaths();
    expect(groups.length).toBeGreaterThan(0);
    for (const own of read().groups) {
      const group = groups.find(({ currency }) => currency === own.currency)!;
      expect(group).toMatchObject({
        conversions: own.conversions,
        attributed: own.attributed,
      });
      for (const buckets of [group.sessions, group.delays])
        expect(buckets.reduce((sum, row) => sum + row.conversions, 0)).toBe(
          own.attributed,
        );
      // Every known journey ends in the conversion.
      expect(
        group.flows!.reduce(
          (sum, flow) => sum + (flow.position === 1 ? flow.conversions : 0),
          0,
        ),
      ).toBe(own.attributed);
      const paths = [...group.paths, ...(group.other ? [group.other] : [])];
      expect(
        String(paths.reduce((sum, row) => sum + BigInt(row.netMinor), 0n)),
      ).toBe(own.netMinor);
    }
    expect(
      groups.some(({ paths }) => paths.some(({ steps }) => steps.length > 2)),
    ).toBe(true);
  });

  it("adds up the paths beyond the limit", () => {
    const full = readPaths({ conversion: "page:/", dimension: "landing" })
      .groups[0]!;
    const short = readPaths({
      conversion: "page:/",
      dimension: "landing",
      limit: 1,
    }).groups[0]!;
    expect(full.flows).toBeNull();
    expect(short.conversions).toBe(full.conversions);
    expect(short.other!.paths).toBe(
      full.paths.length + (full.other?.paths ?? 0) - short.paths.length,
    );
  });

  it("rejects what the attribution report rejects", () => {
    expect(
      generateDemoAttributionPaths(SITE, { ...params, lookback: 14 }),
    ).toMatchObject({ ok: false });
  });
});

describe("demo attribution", () => {
  it("credits every order of the revenue page once under each model", () => {
    const { data: revenue } = generateDemoRevenueReport(SITE, params) as {
      data: RevenueReport;
    };
    const { groups } = read({ renewals: 1 });
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      const own = revenue.currencies.find(
        (item) => item.currency === group.currency,
      )!;
      expect(group).toMatchObject({
        conversions: own.orders,
        visitors: own.buyers,
        grossMinor: own.grossMinor,
        // A refund without an order has no source to be credited to.
        refundsMinor: String(
          BigInt(own.refundsMinor) -
            revenue
              .diagnostics!.refundIssues.filter(
                (item) =>
                  item.issue === "unmatched" &&
                  item.currency === group.currency,
              )
              .reduce((sum, item) => sum + BigInt(item.amountMinor), 0n),
        ),
      });
      for (const model of ATTRIBUTION_MODELS) {
        const credits = group.items.map((row) => row.models[model]);
        expect(
          credits.reduce((sum, credit) => sum + credit.conversions, 0),
        ).toBeCloseTo(group.conversions, 3);
        expect(
          String(credits.reduce((sum, row) => sum + BigInt(row.netMinor), 0n)),
        ).toBe(group.netMinor);
      }
    }
    expect(groups.some((group) => group.averageTouches! > 1)).toBe(true);
  });

  it("converts orders and leaves renewals out by default", () => {
    const all = read({ convert: "EUR", renewals: 1 });
    expect(all.groups.map((group) => group.currency)).toEqual(["EUR"]);
    expect(all.reporting?.currency).toBe("EUR");
    expect(read({ convert: "EUR" }).groups[0]!.conversions).toBeLessThanOrEqual(
      all.groups[0]!.conversions,
    );
  });

  it("counts visitors for goals and events", () => {
    for (const conversion of [
      "goal:demo-goal-signup",
      "event:custom:purchase",
      "page:/",
    ]) {
      const { groups, reporting } = read({ conversion, dimension: "referrer" });
      expect(reporting).toBeNull();
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ currency: null, grossMinor: "0" });
      expect(groups[0]!.conversions).toBe(groups[0]!.visitors);
    }
  });

  it("counts sessions or every time, and conditions like events", () => {
    const count = (conversion: string, counting: string) =>
      read({ conversion, counting }).groups[0]!;
    for (const conversion of ["event:custom:purchase", "page:/"]) {
      const [visitor, session, every] = ["visitor", "session", "every"].map(
        (counting) => count(conversion, counting),
      );
      expect(session!.conversions).toBeGreaterThan(visitor!.conversions);
      expect(every!.conversions).toBeGreaterThanOrEqual(session!.conversions);
      expect(every!.visitors).toBe(visitor!.visitors);
    }
    expect(count('filter:page.path eq "/"', "every").conversions).toBe(
      count("page:/", "every").conversions,
    );
    expect(
      count('filter:event.key eq "custom:purchase"', "every").conversions,
    ).toBe(count("event:custom:purchase", "every").conversions);
  });

  it("adds a trend that adds up to the totals", () => {
    const { groups, trend } = read({ interval: "day", conversion: "page:/" });
    expect(trend!.timestamps).toHaveLength(14);
    expect(trend!.visitors).toBeGreaterThan(groups[0]!.visitors);
    const sum = groups[0]!.items
      .flatMap((row) => row.points!)
      .reduce(
        (total, { models }) => total + (models.last?.conversions ?? 0),
        0,
      );
    expect(sum).toBe(groups[0]!.conversions);
    expect(
      read({
        interval: "day",
        __filterDsl: 'event.name eq "purchase"',
        resolvedScope: "event",
      }).trend!.visitors,
    ).toBeNull();
  });

  it("has values for every dimension", () => {
    for (const dimension of ATTRIBUTION_DIMENSIONS) {
      const { groups } = read({
        conversion: "goal:demo-goal-signup",
        dimension,
      });
      expect(
        groups[0]!.items.filter((row) => row.value).length,
      ).toBeGreaterThan(1);
    }
  });

  it("divides the credits of a value by another dimension", () => {
    const [group] = read({ dimension: "referrer_site" }).groups;
    const { value, models } = group!.items.find((item) => item.value)!;
    const [part] = read({
      dimension: "landing",
      credited: `referrer_site:${value}`,
    }).groups;
    expect(part!.conversions).toBe(group!.conversions);
    for (const model of ATTRIBUTION_MODELS)
      expect(
        part!.items.reduce(
          (sum, item) => sum + BigInt(item.models[model].netMinor),
          0n,
        ),
      ).toBe(BigInt(models[model].netMinor));
    expect(
      generateDemoAttributionReport(SITE, { ...params, credited: "x" }),
    ).toMatchObject({ ok: false });
  });

  it("rejects what the real endpoint rejects", () => {
    const invalid: Record<string, string | number>[] = [
      { conversion: "goal:unknown" },
      { conversion: "event:purchase" },
      { dimension: "region" },
      { counting: "twice" },
      { lookback: 14 },
      { from: to, to },
    ];
    for (const extra of invalid)
      expect(
        generateDemoAttributionReport(SITE, { ...params, ...extra }),
      ).toMatchObject({ ok: false });
  });
});

import { memo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Card, CardContent, CardTitle } from "@insightflare/ui/card";
import { Spinner } from "@insightflare/ui/spinner";
import { RiArrowDownSLine, RiArrowUpSLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { fetchRevenueDistribution } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

interface Props {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly currency: string;
  readonly converted: boolean;
  readonly exponent: number;
  readonly enabled: boolean;
}

/** Percentiles and bands of the order amounts, read only once it is opened. */
export const RevenueDistributionSection = memo(
  function RevenueDistributionSection({
    locale,
    messages,
    siteId,
    window,
    filters,
    currency,
    converted,
    exponent,
    enabled,
  }: Props) {
    const labels = messages.revenue;
    const [open, setOpen] = useState(false);
    const query = useQuery({
      queryKey: [
        "dashboard",
        "revenue-distribution",
        siteId,
        window.from,
        window.to,
        filterQueryKey(filters),
        currency,
        converted,
      ],
      queryFn: ({ signal }) =>
        fetchRevenueDistribution(siteId, window, filters, {
          currency,
          converted,
          signal,
        }),
      enabled: open && enabled,
    });
    const data = query.data;
    const amount = (minor: number | null) =>
      minor === null ? "-" : formatMinorAmount(String(minor), exponent, locale);
    const largest = Math.max(1, ...(data?.bands.map((b) => b.orders) ?? []));

    const content = !data ? (
      <div className="flex min-h-32 items-center justify-center text-sm text-muted-foreground">
        {query.isError ? labels.loadFailed : <Spinner />}
      </div>
    ) : data.orders === 0 ? (
      <div className="flex min-h-32 items-center justify-center text-sm text-muted-foreground">
        {messages.common.noData}
      </div>
    ) : (
      <div className="space-y-4">
        <dl className="grid gap-4 sm:grid-cols-2">
          {(
            [
              [labels.distributionP50, data.p50Minor],
              [labels.distributionP90, data.p90Minor],
            ] as const
          ).map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="font-mono text-2xl tabular-nums">
                {amount(value)}
              </dd>
            </div>
          ))}
        </dl>
        <ul className="space-y-1 text-xs">
          {data.bands.map((band) => (
            <li
              key={band.fromMinor}
              className="grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)_7rem] items-center gap-3"
            >
              <span className="truncate font-mono tabular-nums">
                {band.fromMinor === 0
                  ? amount(0)
                  : `${amount(band.fromMinor)} – <${amount(band.toMinor)}`}
              </span>
              <span className="h-3 bg-muted">
                <span
                  className="block h-full bg-primary"
                  style={{ width: `${(band.orders / largest) * 100}%` }}
                />
              </span>
              <span className="text-right font-mono tabular-nums">
                {numberFormat(locale, band.orders)}
                <span className="ml-2 text-muted-foreground">
                  {percentFormat(locale, band.orders / data.orders)}
                </span>
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          {formatI18nTemplate(labels.distributionNote, { currency })}
        </p>
      </div>
    );

    // The gap of a card would stay below the title while nothing is open.
    return (
      <Card className="gap-0 py-0">
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <CardTitle>{labels.distribution}</CardTitle>
          {open ? (
            <RiArrowUpSLine className="size-4" />
          ) : (
            <RiArrowDownSLine className="size-4" />
          )}
        </button>
        <AutoResizer>
          {open ? (
            <CardContent className="pb-4">
              <AutoTransition>
                <div key={data ? "data" : "loading"}>{content}</div>
              </AutoTransition>
            </CardContent>
          ) : null}
        </AutoResizer>
      </Card>
    );
  },
);

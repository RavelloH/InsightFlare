import { useCallback, useMemo, useState } from "react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
} from "@/components/dashboard/common/tabbed-data-table-card";
import type { AiUsageEntry } from "@/lib/ai/config";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

export type UsageDimension = "userId" | "feature" | "model";
type SortKey = "requests" | "amount" | "share";

interface UsageRow {
  key: string;
  label: string;
  requests: number;
  amount: number;
  share: number;
}

function usageRows(
  entries: readonly AiUsageEntry[],
  dimension: UsageDimension,
  nameOf: (dimension: UsageDimension, id: string) => string,
): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  let total = 0;
  for (const entry of entries) {
    const key = entry[dimension];
    const row = rows.get(key) ?? {
      key,
      label: nameOf(dimension, key),
      requests: 0,
      amount: 0,
      share: 0,
    };
    row.requests += entry.requests;
    row.amount += entry.amount;
    total += entry.amount;
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({
    ...row,
    share: total ? row.amount / total : 0,
  }));
}

/** Who used it, for what and with which model. */
export function AiUsageBreakdownCard({
  dimensions,
  entries,
  version,
  nameOf,
  locale,
  messages,
}: {
  dimensions: readonly [UsageDimension, ...UsageDimension[]];
  /** Undefined until they are loaded. */
  entries: readonly AiUsageEntry[] | undefined;
  /** Differs whenever the entries or their names do. */
  version: string;
  nameOf: (dimension: UsageDimension, id: string) => string;
  locale: Locale;
  messages: AppMessages;
}) {
  const t = messages.aiUsage;
  const [dimension, setDimension] = useState(dimensions[0]);
  const labels = { userId: t.user, feature: t.feature, model: t.model };
  const tab = (value: UsageDimension) => ({
    value,
    label: labels[value],
    columnLabel: labels[value],
  });
  const [first, ...rest] = dimensions;
  const columns = useMemo((): readonly TabbedDataTableColumn<
    UsageRow,
    SortKey,
    UsageDimension
  >[] => {
    const count = (value: number) => numberFormat(locale, Math.round(value));
    return [
      {
        key: "requests",
        label: t.requests,
        getValue: (row) => row.requests,
        format: count,
      },
      {
        key: "amount",
        label: t.usage,
        getValue: (row) => row.amount,
        format: count,
      },
      {
        key: "share",
        label: t.share,
        getValue: (row) => row.share,
        format: (value) => percentFormat(locale, value),
      },
    ];
  }, [locale, t]);
  const loader = useCallback<
    TabbedDataTableLoader<UsageDimension, UsageRow, SortKey>
  >(
    async ({ tab: shown, search }) => {
      const term = search.trim().toLowerCase();
      return {
        items: usageRows(entries ?? [], shown, nameOf).filter(({ label }) =>
          label.toLowerCase().includes(term),
        ),
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [entries, nameOf],
  );
  return (
    <TabbedDataTableCard<UsageDimension, UsageRow, SortKey>
      tabs={[tab(first), ...rest.map(tab)]}
      value={dimension}
      onValueChange={setDimension}
      columns={columns}
      loader={loader}
      queryEnabled={entries !== undefined}
      requestKey={`ai-usage:${version}`}
      contentTransitionKey="ai-usage"
      defaultSort={{ key: "amount", direction: "desc" }}
      rowAdapter={{
        getKey: (row) => row.key,
        getSearchText: (row) => row.label,
        getExportLabel: (row) => row.label,
        // A user may be called anything, even "Unknown".
        getLabelKind: () => "named",
        getInteractive: () => false,
      }}
      renderLabel={(row) => (
        <bdi className="block truncate" title={row.label}>
          {row.label}
        </bdi>
      )}
      // The explanation is about the data of a site.
      renderAction={undefined}
      sortActionLabel={(label) =>
        formatI18nTemplate(messages.common.sortBy, { label })
      }
      loadingLabel={messages.common.loading}
      emptyLabel={t.empty}
      errorLabel={t.loadFailed}
      search={{
        actionLabel: messages.common.search,
        placeholder: ({ label }) =>
          formatI18nTemplate(messages.overview.searchInTab, { tab: label }),
      }}
      export={{ labels: messages.common.tableExport }}
      className="h-full"
    />
  );
}

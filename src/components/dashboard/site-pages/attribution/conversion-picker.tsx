import { useCallback, useEffect, useMemo, useState } from "react";
import { RiFilter2Line } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import {
  SearchablePicker,
  type SearchablePickerGroup,
  type SearchablePickerItem,
} from "@/components/dashboard/common/searchable-picker";
import { GoalFilterDialog } from "@/components/dashboard/site-pages/goals/goal-filter-dialog";
import { parseAttributionConversion } from "@/lib/attribution/report";
import { fetchGoals } from "@/lib/dashboard/client/data/goals";
import {
  fetchEventTypesTab,
  fetchOverviewPageCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { AppMessages } from "@/lib/i18n/messages";

/** Purchases are a choice of their own, and refunds are no conversion. */
const ORDER_EVENTS = new Set(["system:@purchase", "system:@refund"]);

const goalsQuery = (siteId: string) => ({
  queryKey: ["dashboard", "attribution-goals", siteId],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    fetchGoals(siteId, { limit: 100, signal }),
});

/** Names a conversion like the picker does. */
export function useConversionName(messages: AppMessages, siteId: string) {
  const labels = messages.attribution;
  const goals = useQuery(goalsQuery(siteId)).data?.data.items;
  return useCallback(
    (value: string): string => {
      const conversion = parseAttributionConversion(value);
      switch (conversion?.kind) {
        case "purchase":
          return labels.purchases;
        case "page":
          return conversion.path;
        case "event": {
          // Pages and events may not occur in a period, so they name themselves.
          const event = parseEventKey(conversion.eventKey);
          return event
            ? eventDisplayLabel(event.name, event.system ? "system" : "custom")
            : conversion.eventKey;
        }
        case "goal":
          return (
            goals?.find(({ id }) => id === conversion.goalId)?.name ??
            labels.goalFallback
          );
        default:
          return labels.customCondition;
      }
    },
    [goals, labels],
  );
}

/** Choose what counts as a conversion: orders, a goal, a page, an event, or
 * whatever a condition selects. */
export function ConversionPicker({
  messages,
  siteId,
  window,
  value,
  label,
  placeholder,
  exclude,
  enabled,
  onChange,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  /** "" if there is no choice yet. */
  readonly value: string;
  readonly label?: string;
  /** Shown instead of a value. */
  readonly placeholder?: string;
  /** Conversions that are not offered. */
  readonly exclude?: readonly string[];
  readonly enabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const labels = messages.attribution;
  // Null until the picker is opened, which is when pages and events are read.
  const [search, setSearch] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [term, setTerm] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [search]);

  const nameOf = useConversionName(messages, siteId);
  const goals = useQuery(goalsQuery(siteId));
  // One list is still useful if the other one cannot be read.
  const list = <Row,>(
    kind: "pages" | "events",
    read: (options: {
      limit: number;
      search?: string;
      signal: AbortSignal;
    }) => Promise<{ items: Row[] }>,
  ) => ({
    queryKey: [
      "dashboard",
      `attribution-${kind}`,
      siteId,
      window.from,
      window.to,
      window.timeZone,
      term,
    ],
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      (await read({ limit: 100, ...(term ? { search: term } : {}), signal }))
        .items,
    placeholderData: (
      data: Row[] | undefined,
      last: { readonly queryKey: readonly unknown[] } | undefined,
    ) => (last?.queryKey[2] === siteId ? data : undefined),
    enabled: enabled && term !== null,
  });
  const pages = useQuery(
    list("pages", (options) =>
      fetchOverviewPageCardTab(siteId, window, "path", undefined, options),
    ),
  );
  const events = useQuery(
    list("events", (options) =>
      fetchEventTypesTab(siteId, window, undefined, options),
    ),
  );

  const offered = useMemo(
    (): SearchablePickerGroup[] => [
      {
        key: "purchase",
        items: [{ value: "purchase", label: labels.purchases }],
      },
      {
        key: "goals",
        label: labels.goals,
        items: (goals.data?.data.items ?? []).map((goal) => ({
          value: `goal:${goal.id}`,
          label: goal.name,
        })),
      },
      {
        key: "events",
        label: labels.events,
        items: (events.data ?? []).flatMap((row): SearchablePickerItem[] =>
          row.eventKey && !ORDER_EVENTS.has(row.eventKey)
            ? [
                {
                  value: `event:${row.eventKey}`,
                  label: eventDisplayLabel(row.label, row.kind),
                },
              ]
            : [],
        ),
      },
      // Last, because there are usually the most of them.
      {
        key: "pages",
        label: labels.pages,
        items: (pages.data ?? []).flatMap(({ label }) =>
          label.startsWith("/") ? [{ value: `page:${label}`, label }] : [],
        ),
      },
    ],
    [pages.data, events.data, goals.data, labels],
  );

  const groups = exclude
    ? offered.flatMap((group) => {
        const items = group.items.filter(
          (item) => !exclude.includes(item.value),
        );
        return items.length ? [{ ...group, items }] : [];
      })
    : offered;

  const conversion = parseAttributionConversion(value);
  const condition = conversion?.kind === "filter" ? conversion : null;

  return (
    <>
      <SearchablePicker
        label={label ?? labels.conversion}
        value={value}
        display={placeholder ?? nameOf(value)}
        groups={groups}
        searchPlaceholder={labels.searchConversion}
        emptyLabel={messages.common.noData}
        className="max-w-56"
        onChange={onChange}
        onSearch={setSearch}
        action={{
          label: labels.customCondition,
          icon: <RiFilter2Line className="size-4 shrink-0" />,
          active: condition !== null,
          onSelect: () => setEditing(true),
        }}
      />
      <GoalFilterDialog
        open={editing}
        filterDsl={condition?.filterDsl ?? ""}
        labels={messages.goals}
        messages={messages}
        siteId={siteId}
        window={window}
        onOpenChange={setEditing}
        onApply={(filterDsl) => {
          setEditing(false);
          if (filterDsl.trim()) onChange(`filter:${filterDsl}`);
        }}
      />
    </>
  );
}

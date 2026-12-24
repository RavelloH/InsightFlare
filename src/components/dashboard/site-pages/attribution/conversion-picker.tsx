import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  SearchablePicker,
  type SearchablePickerItem,
} from "@/components/dashboard/common/searchable-picker";
import { parseAttributionConversion } from "@/lib/attribution/report";
import { fetchGoals } from "@/lib/dashboard/client/data/goals";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { AppMessages } from "@/lib/i18n/messages";

/** Purchases are a choice of their own, and refunds are no conversion. */
const ORDER_EVENTS = new Set(["system:@purchase", "system:@refund"]);

/** Choose what counts as a conversion: orders, a goal or an event. */
export function ConversionPicker({
  messages,
  siteId,
  window,
  value,
  enabled,
  onChange,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly value: string;
  readonly enabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const labels = messages.attribution;
  // Null until the picker is opened, which is when events are read.
  const [search, setSearch] = useState<string | null>(null);
  const [term, setTerm] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [search]);

  const goals = useQuery({
    queryKey: ["dashboard", "attribution-goals", siteId],
    queryFn: ({ signal }) => fetchGoals(siteId, { limit: 100, signal }),
  });
  const events = useQuery({
    queryKey: [
      "dashboard",
      "attribution-events",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      term,
    ],
    queryFn: ({ signal }) =>
      fetchEventTypesTab(siteId, window, undefined, {
        limit: 100,
        ...(term ? { search: term } : {}),
        signal,
      }),
    placeholderData: (data, last) =>
      last?.queryKey[2] === siteId ? data : undefined,
    enabled: enabled && term !== null,
  });

  const groups = useMemo(
    () => [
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
        items: (events.data?.items ?? []).flatMap(
          (row): SearchablePickerItem[] =>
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
    ],
    [events.data, goals.data, labels],
  );

  // A chosen event may not occur in this period, so it names itself.
  const conversion = parseAttributionConversion(value);
  const event =
    conversion?.kind === "event" ? parseEventKey(conversion.eventKey) : null;
  const display = event
    ? eventDisplayLabel(event.name, event.system ? "system" : "custom")
    : (groups
        .flatMap((group) => group.items)
        .find((item) => item.value === value)?.label ?? labels.goalFallback);

  return (
    <SearchablePicker
      label={labels.conversion}
      value={value}
      display={display}
      groups={groups}
      searchPlaceholder={labels.searchConversion}
      emptyLabel={messages.common.noData}
      className="max-w-56"
      onChange={onChange}
      onSearch={setSearch}
    />
  );
}

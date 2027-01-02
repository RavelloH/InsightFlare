import { useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { useQuery } from "@tanstack/react-query";

import { SearchablePicker } from "@/components/dashboard/common/searchable-picker";
import type { RetentionGranularity } from "@/lib/dashboard/client/data/index";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { AppMessages } from "@/lib/i18n/messages";

export const RETENTION_GRANULARITIES = [
  "minute",
  "hour",
  "day",
  "week",
  "month",
] as const satisfies readonly RetentionGranularity[];

const NOMINAL_MS: Record<RetentionGranularity, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 28 * 86_400_000,
};

/** The server refuses more buckets than this. */
export function retentionGranularityFits(
  window: Pick<TimeWindow, "from" | "to">,
  granularity: RetentionGranularity,
): boolean {
  return (window.to - window.from) / NOMINAL_MS[granularity] <= 2000;
}

function keyName(key: string): string {
  const parsed = parseEventKey(key);
  return parsed
    ? eventDisplayLabel(parsed.name, parsed.system ? "system" : "custom")
    : key;
}

function EventChoice({
  siteId,
  window,
  labels,
  label,
  value,
  anyLabel,
  onChange,
}: {
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly labels: AppMessages["retention"];
  readonly label: string;
  /** An event key, or "" for any behaviour. */
  readonly value: string;
  readonly anyLabel: string;
  readonly onChange: (key: string) => void;
}) {
  // Null until the picker is opened, which is when events are read.
  const [search, setSearch] = useState<string | null>(null);
  const events = useQuery({
    queryKey: [
      "dashboard",
      "retention-events",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      search,
    ],
    queryFn: ({ signal }) =>
      fetchEventTypesTab(siteId, window, undefined, {
        limit: 100,
        signal,
        ...(search ? { search } : {}),
      }),
    enabled: search !== null,
  });
  const items = (events.data?.items ?? []).flatMap((item) => {
    const key = item.eventKey ?? eventKey(item.label, false);
    return parseEventKey(key)
      ? [{ value: key, label: eventDisplayLabel(item.label, item.kind) }]
      : [];
  });

  return (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground">{label}</span>
      <SearchablePicker
        label={label}
        display={value ? keyName(value) : anyLabel}
        value={value}
        emptyOption={anyLabel}
        groups={[{ key: "events", items }]}
        searchPlaceholder={labels.searchEvents}
        emptyLabel={events.isFetching ? labels.loadingEvents : labels.noEvents}
        align="start"
        className="max-w-56"
        onSearch={setSearch}
        onChange={onChange}
      />
    </div>
  );
}

export function RetentionBehaviorBar({
  siteId,
  window,
  labels,
  granularity,
  startEvent,
  returnEvent,
  eventsAvailable,
  onGranularityChange,
  onStartEventChange,
  onReturnEventChange,
}: {
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly labels: AppMessages["retention"];
  /** "" follows the dashboard interval. */
  readonly granularity: RetentionGranularity | "";
  readonly startEvent: string;
  readonly returnEvent: string;
  readonly eventsAvailable: boolean;
  readonly onGranularityChange: (value: RetentionGranularity | "") => void;
  readonly onStartEventChange: (key: string) => void;
  readonly onReturnEventChange: (key: string) => void;
}) {
  // With one side chosen the other counts any event, not any page view.
  const anyLabel =
    startEvent || returnEvent ? labels.anyEvent : labels.pageVisit;
  const names: Record<RetentionGranularity, string> = {
    minute: labels.granularityMinute,
    hour: labels.granularityHour,
    day: labels.granularityDay,
    week: labels.granularityWeek,
    month: labels.granularityMonth,
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
      {eventsAvailable ? (
        <>
          <EventChoice
            siteId={siteId}
            window={window}
            labels={labels}
            label={labels.startBehavior}
            value={startEvent}
            anyLabel={anyLabel}
            onChange={onStartEventChange}
          />
          <EventChoice
            siteId={siteId}
            window={window}
            labels={labels}
            label={labels.returnBehavior}
            value={returnEvent}
            anyLabel={anyLabel}
            onChange={onReturnEventChange}
          />
        </>
      ) : null}
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">{labels.granularity}</span>
        <Select
          value={granularity || "auto"}
          onValueChange={(value) =>
            onGranularityChange(
              value === "auto" ? "" : (value as RetentionGranularity),
            )
          }
        >
          <SelectTrigger size="sm" aria-label={labels.granularity}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">{labels.granularityAuto}</SelectItem>
            {RETENTION_GRANULARITIES.map((item) => (
              <SelectItem
                key={item}
                value={item}
                disabled={!retentionGranularityFits(window, item)}
              >
                {names[item]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

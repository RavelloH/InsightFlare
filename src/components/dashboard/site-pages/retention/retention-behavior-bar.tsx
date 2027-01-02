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
import type { RetentionCalculation } from "@/components/dashboard/site-pages/retention/model";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { RetentionBreakdown } from "@/lib/edge/analytics/contract/types";
import type { AppMessages } from "@/lib/i18n/messages";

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
    <SearchablePicker
      label={label}
      display={`${label} · ${value ? keyName(value) : anyLabel}`}
      value={value}
      emptyOption={anyLabel}
      groups={[{ key: "events", items }]}
      searchPlaceholder={labels.searchEvents}
      emptyLabel={events.isFetching ? labels.loadingEvents : labels.noEvents}
      className="max-w-64"
      onSearch={setSearch}
      onChange={onChange}
    />
  );
}

export function RetentionCalculationSelect({
  labels,
  value,
  onChange,
}: {
  readonly labels: AppMessages["retention"];
  readonly value: RetentionCalculation;
  readonly onChange: (value: RetentionCalculation) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => onChange(next as RetentionCalculation)}
    >
      <SelectTrigger aria-label={labels.calculation}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="exact">{labels.calculationExact}</SelectItem>
        <SelectItem value="onOrAfter">{labels.calculationOnOrAfter}</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function RetentionBreakdownSelect({
  labels,
  value,
  onChange,
}: {
  readonly labels: AppMessages["retention"];
  readonly value: RetentionBreakdown | "";
  readonly onChange: (value: RetentionBreakdown | "") => void;
}) {
  return (
    <Select
      value={value || "none"}
      onValueChange={(next) =>
        onChange(next === "none" ? "" : (next as RetentionBreakdown))
      }
    >
      <SelectTrigger aria-label={labels.breakdown}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="none">{labels.breakdownNone}</SelectItem>
        <SelectItem value="referrer">{labels.breakdownReferrer}</SelectItem>
        <SelectItem value="country">{labels.breakdownCountry}</SelectItem>
        <SelectItem value="device">{labels.breakdownDevice}</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function RetentionCountBySelect({
  labels,
  value,
  onChange,
}: {
  readonly labels: AppMessages["retention"];
  readonly value: "user" | "";
  readonly onChange: (value: "user" | "") => void;
}) {
  return (
    <Select
      value={value || "visitor"}
      onValueChange={(next) => onChange(next === "user" ? "user" : "")}
    >
      <SelectTrigger aria-label={labels.countBy}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="visitor">{labels.countByVisitor}</SelectItem>
        <SelectItem value="user">{labels.countByUser}</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function RetentionBehaviorBar({
  siteId,
  window,
  labels,
  startEvent,
  returnEvent,
  onStartEventChange,
  onReturnEventChange,
}: {
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly labels: AppMessages["retention"];
  readonly startEvent: string;
  readonly returnEvent: string;
  readonly onStartEventChange: (key: string) => void;
  readonly onReturnEventChange: (key: string) => void;
}) {
  // With one side chosen the other counts any event, not any page view.
  const anyLabel =
    startEvent || returnEvent ? labels.anyEvent : labels.pageVisit;
  return (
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
  );
}

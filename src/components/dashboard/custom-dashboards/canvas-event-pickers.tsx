import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { SearchablePicker } from "@/components/dashboard/common/searchable-picker";
import { fetchEventTypeFields } from "@/lib/dashboard/client/data/events";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy, canvasValueLabel } from "./canvas-editor-copy";

export type PickedValueType = "string" | "number" | "boolean";

const DAY = 86_400_000;

function useRecentWindow() {
  return useState((): TimeWindow => {
    const to = Date.now();
    return {
      from: to - 30 * DAY,
      to,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      preset: "30d",
      interval: "day",
    };
  })[0];
}

/** Adds one of the site's events to the typed list. */
export function EventPicker({
  siteId,
  locale,
  chosen,
  onPick,
}: {
  readonly siteId: string;
  readonly locale: Locale;
  readonly chosen: readonly string[];
  /** Receives the text to type: a name, or `system:<name>`. */
  readonly onPick: (target: string) => void;
}) {
  const window = useRecentWindow();
  const [search, setSearch] = useState<string | null>(null);
  const events = useQuery({
    queryKey: ["canvas-editor", "events", siteId, window.to, search],
    queryFn: ({ signal }) =>
      fetchEventTypesTab(siteId, window, undefined, {
        limit: 50,
        signal,
        search: search ?? "",
      }),
    enabled: search !== null,
    staleTime: 60_000,
  });
  const items = (events.data?.items ?? []).flatMap((item) => {
    const key = item.eventKey ?? eventKey(item.label, false);
    const parsed = parseEventKey(key);
    if (!parsed) return [];
    const value =
      parsed.system || parsed.name.includes(":") ? key : parsed.name;
    return chosen.includes(value) || chosen.includes(key)
      ? []
      : [{ value, label: eventDisplayLabel(item.label, item.kind) }];
  });
  const label = canvasCopy(locale, "pickEvent");
  return (
    <SearchablePicker
      label={label}
      display={label}
      value=""
      groups={[{ key: "events", items }]}
      searchPlaceholder={canvasCopy(locale, "searchEvents")}
      emptyLabel={canvasCopy(
        locale,
        events.isFetching ? "loadingCandidates" : "noCandidates",
      )}
      className="shrink-0"
      onSearch={setSearch}
      onChange={onPick}
    />
  );
}

const usablePath = (path: string) =>
  path
    .split("/")
    .slice(1)
    .every((segment) => segment !== "" && segment !== "*");

/** Chooses a property that the chosen events actually carried. */
export function PropertyPicker({
  siteId,
  locale,
  label,
  targets,
  numeric,
  onPick,
}: {
  readonly siteId: string;
  readonly locale: Locale;
  readonly label: string;
  /** Typed event targets; empty means every event. */
  readonly targets: readonly string[];
  readonly numeric: boolean;
  readonly onPick: (path: string, valueType: PickedValueType) => void;
}) {
  const window = useRecentWindow();
  const [opened, setOpened] = useState(false);
  const keys = targets
    .slice(0, 4)
    .map((target) =>
      parseEventKey(target) ? target : eventKey(target, false),
    );
  const fields = useQuery({
    queryKey: ["canvas-editor", "fields", siteId, window.to, keys],
    queryFn: async ({ signal }) => {
      const pages = await Promise.all(
        (keys.length ? keys : [undefined]).map((key) =>
          fetchEventTypeFields(siteId, window, undefined, undefined, {
            limit: 100,
            signal,
            eventKey: key,
          }),
        ),
      );
      return pages.flatMap((page) => page.data.items);
    },
    enabled: opened,
    staleTime: 60_000,
  });
  const found = new Map<string, { path: string; type: PickedValueType }>();
  for (const { path, valueType } of fields.data ?? []) {
    if (
      (valueType === "string" ||
        valueType === "number" ||
        valueType === "boolean") &&
      (!numeric || valueType === "number") &&
      usablePath(path)
    )
      found.set(`${valueType} ${path}`, { path, type: valueType });
  }
  const items = [...found]
    .sort(([, a], [, b]) => a.path.localeCompare(b.path))
    .map(([value, field]) => ({
      value,
      label: numeric
        ? field.path
        : `${field.path} · ${canvasValueLabel(field.type, locale)}`,
    }));
  const shown = canvasCopy(locale, "pickProperty");
  return (
    <SearchablePicker
      label={label}
      display={shown}
      value=""
      groups={[{ key: "fields", items }]}
      searchPlaceholder={canvasCopy(locale, "searchProperties")}
      emptyLabel={canvasCopy(
        locale,
        fields.isFetching ? "loadingCandidates" : "noCandidates",
      )}
      className="shrink-0"
      onSearch={() => setOpened(true)}
      onChange={(value) => {
        const field = found.get(value);
        if (field) onPick(field.path, field.type);
      }}
    />
  );
}

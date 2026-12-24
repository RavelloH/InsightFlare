import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  SearchablePicker,
  type SearchablePickerItem,
} from "@/components/dashboard/common/searchable-picker";
import {
  fetchEventTypesTab,
  fetchOverviewPageCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  eventKindOf,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  mergePathIds,
  type SessionPathDirection,
} from "@/lib/session-paths/report";

/** The name of a page or event as a step of a path. */
export function pathNodeLabel(node: string): string {
  if (node.startsWith("page:")) return node.slice("page:".length) || "—";
  const event = parseEventKey(node.slice("event:".length));
  return event
    ? eventDisplayLabel(event.name, eventKindOf(event.name, event.system))
    : node;
}

/** Choose the page or event that paths start or end with. */
export function PathAnchorPicker({
  messages,
  siteId,
  window,
  direction,
  value,
  mergeIds,
  enabled,
  onChange,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly direction: SessionPathDirection;
  /** "" for the start or end of every session. */
  readonly value: string;
  readonly mergeIds: boolean;
  readonly enabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const labels = messages.sessionPaths;
  // Null until the picker is opened, which is when the lists are read.
  const [search, setSearch] = useState<string | null>(null);
  const [term, setTerm] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [search]);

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
      `session-path-${kind}`,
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

  const groups = useMemo(() => {
    const paths = (pages.data ?? []).flatMap(({ label }) =>
      label.startsWith("/") ? [label] : [],
    );
    // A search for one of the numbers still finds its page.
    const names = new Map<string, string>();
    for (const path of paths) {
      const merged = mergeIds ? mergePathIds(path) : path;
      if (!names.has(merged)) names.set(merged, path);
    }
    const typed = search?.toLowerCase() ?? "";
    return [
      {
        key: "pages",
        label: labels.nodes.pages,
        items: [...names].map(([merged, path]): SearchablePickerItem =>
          merged.toLowerCase().includes(typed)
            ? { value: `page:${merged}`, label: merged }
            : { value: `page:${merged}`, label: path },
        ),
      },
      {
        key: "events",
        label: labels.nodes.events,
        items: (events.data ?? []).flatMap((row): SearchablePickerItem[] =>
          row.eventKey
            ? [
                {
                  value: `event:${row.eventKey}`,
                  label: eventDisplayLabel(row.label, row.kind),
                },
              ]
            : [],
        ),
      },
    ];
  }, [events.data, labels, mergeIds, pages.data, search]);

  const { anchor, session } =
    direction === "forward" ? labels.forward : labels.backward;
  return (
    <SearchablePicker
      label={anchor}
      value={value}
      display={value ? `${anchor}: ${pathNodeLabel(value)}` : session}
      groups={groups}
      emptyOption={session}
      searchPlaceholder={labels.searchAnchor}
      emptyLabel={messages.common.noData}
      className="max-w-64"
      onChange={onChange}
      onSearch={setSearch}
    />
  );
}

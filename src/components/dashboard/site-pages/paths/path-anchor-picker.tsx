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
  mergePath,
  type SessionPathGrouping,
  type SessionPathNodes,
} from "@/lib/session-paths/report";

/** The name of a page or event as a step of a path. */
export function pathNodeLabel(node: string): string {
  if (node.startsWith("page:")) return node.slice("page:".length) || "—";
  const event = parseEventKey(node.slice("event:".length));
  return event
    ? eventDisplayLabel(event.name, eventKindOf(event.name, event.system))
    : node;
}

interface PathNodePickerProps {
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly grouping: SessionPathGrouping;
  readonly enabled: boolean;
  readonly onChange: (value: string) => void;
}

/** Choose one of the pages and events of the site. */
export function PathNodePicker({
  messages,
  siteId,
  window,
  label,
  display,
  value = "",
  emptyOption,
  nodes = "both",
  hidden,
  grouping,
  enabled,
  disabled,
  className = "max-w-64",
  onChange,
}: PathNodePickerProps & {
  readonly label: string;
  readonly display: string;
  readonly value?: string;
  /** Label of the option "". */
  readonly emptyOption?: string;
  readonly nodes?: SessionPathNodes;
  /** Not offered. */
  readonly hidden?: readonly string[];
  readonly disabled?: boolean;
  readonly className?: string;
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
    enabled: enabled && term !== null && (nodes === "both" || nodes === kind),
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
      const merged = mergePath(path, grouping);
      if (!names.has(merged)) names.set(merged, path);
    }
    const typed = search?.toLowerCase() ?? "";
    const all = [
      {
        key: "pages" as const,
        label: labels.nodes.pages,
        items: [...names].map(([merged, path]): SearchablePickerItem =>
          merged.toLowerCase().includes(typed)
            ? { value: `page:${merged}`, label: merged }
            : { value: `page:${merged}`, label: path },
        ),
      },
      {
        key: "events" as const,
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
    return all
      .filter(({ key }) => nodes === "both" || nodes === key)
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => !hidden?.includes(item.value)),
      }));
  }, [events.data, grouping, hidden, labels, nodes, pages.data, search]);

  return (
    <SearchablePicker
      label={label}
      value={value}
      display={display}
      groups={groups}
      emptyOption={emptyOption}
      disabled={disabled}
      searchPlaceholder={labels.searchAnchor}
      emptyLabel={messages.common.noData}
      className={className}
      onChange={onChange}
      onSearch={setSearch}
    />
  );
}

/** Choose the page or event where paths start or end. */
export function PathAnchorPicker({
  side,
  value,
  ...props
}: PathNodePickerProps & {
  readonly side: "start" | "end";
  /** "" for the start or end of every session. */
  readonly value: string;
}) {
  const labels = props.messages.sessionPaths;
  const { anchor, session } = side === "start" ? labels.start : labels.end;
  return (
    <PathNodePicker
      {...props}
      label={anchor}
      value={value}
      display={`${anchor}: ${value ? pathNodeLabel(value) : session}`}
      emptyOption={session}
    />
  );
}

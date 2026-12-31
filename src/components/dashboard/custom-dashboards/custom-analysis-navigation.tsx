import { type ReactElement, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  ResponsiveSearchablePopover,
  ResponsiveSearchablePopoverContent,
  ResponsiveSearchablePopoverTrigger,
} from "@insightflare/ui/responsive-searchable-popover";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiCheckLine,
  RiLayoutGridLine,
  RiPieChart2Line,
} from "@remixicon/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import {
  analysisHref,
  customAnalysisListQueryOptions,
} from "@/lib/custom-dashboards/client/custom-analyses";
import type { AppMessages } from "@/lib/i18n/messages";
import Link, { usePathname, useSearchParams } from "@/lib/router";

const ROW =
  "flex w-full items-center gap-2 px-3 py-2 text-xs outline-hidden transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent";

export function CustomAnalysisMenu({
  trigger,
  base,
  viewer,
  siteId,
  canCreate,
  messages,
}: {
  trigger: ReactElement;
  base: string;
  viewer: string;
  siteId: string;
  canCreate: boolean;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses;
  const search = useSearchParams();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const list = useQuery({
    ...customAnalysisListQueryOptions(viewer, siteId, term.trim()),
    placeholderData: keepPreviousData,
  });
  const close = () => setOpen(false);
  const actions = [
    { to: base, label: copy.manage, Icon: RiLayoutGridLine },
    ...(canCreate
      ? [{ to: base + "/new", label: copy.create, Icon: RiAddLine }]
      : []),
  ];
  return (
    <ResponsiveSearchablePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTerm("");
      }}
    >
      <ResponsiveSearchablePopoverTrigger asChild>
        {trigger}
      </ResponsiveSearchablePopoverTrigger>
      <ResponsiveSearchablePopoverContent
        align="start"
        className="w-64"
        drawerTitle={copy.title}
        searchValue={term}
        searchPlaceholder={copy.search}
        searchInputProps={{ autoFocus: true, maxLength: 120 }}
        onSearchValueChange={setTerm}
        header={
          <div className="shrink-0 border-b py-1">
            {actions.map(({ to, label, Icon }) => (
              <Link
                key={to}
                href={analysisHref(to, search)}
                className={ROW}
                onClick={close}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden />
                {label}
              </Link>
            ))}
          </div>
        }
      >
        <AutoResizer duration={0.2}>
          <AutoTransition
            className=""
            duration={0.15}
            initial={false}
            transitionKey={
              list.data?.items.map((item) => item.id).join() ||
              (list.isPending ? "loading" : list.isError ? "error" : "empty")
            }
          >
            <div className="py-1">
              {list.data?.items.map((item) => {
                const to = base + "/" + encodeURIComponent(item.id);
                const current = pathname.replace(/\/$/, "").endsWith(to);
                return (
                  <Link
                    key={item.id}
                    href={analysisHref(to, search)}
                    className={ROW}
                    aria-current={current ? "page" : undefined}
                    data-selected-item={current}
                    onClick={close}
                  >
                    <RiPieChart2Line
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate" title={item.name}>
                      {item.name}
                    </span>
                    {current && (
                      <RiCheckLine className="size-3.5 shrink-0" aria-hidden />
                    )}
                  </Link>
                );
              })}
              {!list.data?.items.length && (
                <div className="flex justify-center px-3 py-4 text-center text-xs text-muted-foreground">
                  {list.isPending ? (
                    <Spinner />
                  ) : list.isError ? (
                    copy.loadFailed
                  ) : (
                    copy.empty
                  )}
                </div>
              )}
            </div>
          </AutoTransition>
        </AutoResizer>
      </ResponsiveSearchablePopoverContent>
    </ResponsiveSearchablePopover>
  );
}

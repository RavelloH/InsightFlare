import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@insightflare/ui/sidebar";
import {
  RiAddLine,
  RiArrowDownSLine,
  RiArrowUpSLine,
  RiDashboardLine,
  RiGroupLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import {
  dashboardDetailQueryOptions,
  dashboardListQueryOptions,
} from "@/lib/custom-dashboards/client/api";
import { canvasDashboardNavigationHref } from "@/lib/custom-dashboards/contract/canvas-http";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";

/** Dashboards shown before the rest collapse behind a toggle. */
const VISIBLE_DASHBOARDS = 3;

export function CustomDashboardsSidebarGroup({
  label,
  createLabel,
  messages,
  userId,
  teamId,
  hrefFor,
  activeDashboardId,
}: {
  readonly label: string;
  readonly createLabel: string;
  readonly messages: AppMessages;
  readonly userId: string;
  /** null lists personal dashboards. */
  readonly teamId: string | null;
  readonly hrefFor: (dashboardId: string) => string;
  readonly activeDashboardId?: string;
}) {
  const copy = messages.customDashboards;
  const query = useQuery(dashboardListQueryOptions(userId, teamId));
  const [expanded, setExpanded] = useState(false);
  const items = query.data?.items ?? [];
  const activeIndex = items.findIndex((item) => item.id === activeDashboardId);
  // Keep the open dashboard visible even when it sits in the collapsed part.
  const showAll = expanded || activeIndex >= VISIBLE_DASHBOARDS;
  const visible = showAll ? items : items.slice(0, VISIBLE_DASHBOARDS);
  const hidden = items.length - VISIBLE_DASHBOARDS;

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <AutoResizer initial={false} duration={0.2}>
          <SidebarMenu>
            {visible.map((item) => (
              <SidebarMenuItem key={item.id}>
                <SidebarMenuButton
                  asChild
                  isActive={item.id === activeDashboardId}
                  tooltip={item.name}
                >
                  <Link
                    href={canvasDashboardNavigationHref(hrefFor(item.id), item)}
                  >
                    <RiDashboardLine />
                    <span className="truncate">{item.name}</span>
                    {item.visibility === "team" ? (
                      <RiGroupLine
                        className="ml-auto size-3.5 text-muted-foreground"
                        aria-label={copy.shared}
                      />
                    ) : null}
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
            {/* Creating lives with the overflow: shown once the list is
                expanded, or always when nothing is collapsed. */}
            {hidden <= 0 || showAll || activeDashboardId === "new" ? (
              <SidebarMenuItem>
                <SidebarMenuButton
                  asChild
                  isActive={activeDashboardId === "new"}
                  tooltip={createLabel}
                >
                  <Link href={hrefFor("new")}>
                    <RiAddLine />
                    <span>{createLabel}</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
            {hidden > 0 && activeIndex < VISIBLE_DASHBOARDS ? (
              <SidebarMenuItem>
                <SidebarMenuButton
                  type="button"
                  className="text-muted-foreground"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((value) => !value)}
                >
                  {expanded ? <RiArrowUpSLine /> : <RiArrowDownSLine />}
                  <span>
                    {expanded
                      ? copy.showLess
                      : formatI18nTemplate(copy.showMore, { count: hidden })}
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
          </SidebarMenu>
        </AutoResizer>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/**
 * Header breadcrumb label for the open dashboard. Reads the list the sidebar
 * already loaded, so it adds no request.
 */
export function useDashboardBreadcrumbName({
  userId,
  teamId,
  dashboardId,
  createLabel,
}: {
  readonly userId: string;
  readonly teamId: string | null;
  readonly dashboardId: string | undefined;
  readonly createLabel: string;
}): string | null {
  const query = useQuery({
    ...dashboardListQueryOptions(userId, teamId),
    enabled: Boolean(dashboardId),
  });
  // Subscribes to the page's own detail read (never fetches here), so a
  // dashboard opened outside this list (e.g. a team dashboard reached by a
  // personal link) still names itself.
  const detail = useQuery({
    ...dashboardDetailQueryOptions(userId, dashboardId ?? ""),
    enabled: false,
  });
  if (!dashboardId) return null;
  if (dashboardId === "new") return createLabel;
  return (
    query.data?.items.find((item) => item.id === dashboardId)?.name ??
    detail.data?.dashboard.name ??
    null
  );
}

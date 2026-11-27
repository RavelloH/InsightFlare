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

import { dashboardListQueryOptions } from "@/lib/custom-dashboards/client/api";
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
                  <Link href={hrefFor(item.id)}>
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
            <SidebarMenuItem>
              <SidebarMenuButton
                type="button"
                aria-disabled="true"
                tooltip={createLabel}
                className="aria-disabled:pointer-events-auto aria-disabled:opacity-100"
              >
                <RiAddLine />
                <span>{createLabel}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </AutoResizer>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

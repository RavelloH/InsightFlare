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
  canvasDashboardDetailQueryOptions,
  dashboardListQueryOptions,
} from "@/lib/custom-dashboards/client/api";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";

/** Dashboards shown before the rest collapse behind a toggle. */
const VISIBLE_DASHBOARDS = 3;

function dashboardPageFamily(name: string) {
  const match = /^(.*?)(?:\s*·\s*|\s+)(\d+)\s*[/／]\s*(\d+)\s*$/u.exec(
    name.trim(),
  );
  const baseName = match?.[1]?.trim() || name.trim();
  return {
    key: baseName.toLowerCase(),
    page: match ? Number(match[2]) : 1,
    total: match ? Number(match[3]) : 1,
    numbered: Boolean(match),
  };
}

/** Keep dashboard pages with a `2/4` suffix adjacent and in page order. */
function orderDashboardPages<
  T extends { readonly name: string; readonly updatedAt: number },
>(items: readonly T[]) {
  const decorated = items.map((item, index) => ({
    item,
    index,
    family: dashboardPageFamily(item.name),
  }));
  const groups = new Map<string, { updatedAt: number; firstIndex: number }>();
  for (const entry of decorated) {
    const group = groups.get(entry.family.key);
    if (group) {
      group.updatedAt = Math.max(group.updatedAt, entry.item.updatedAt);
    } else {
      groups.set(entry.family.key, {
        updatedAt: entry.item.updatedAt,
        firstIndex: entry.index,
      });
    }
  }

  return decorated
    .sort((left, right) => {
      const leftGroup = groups.get(left.family.key)!;
      const rightGroup = groups.get(right.family.key)!;
      if (leftGroup.updatedAt !== rightGroup.updatedAt)
        return rightGroup.updatedAt - leftGroup.updatedAt;
      if (leftGroup.firstIndex !== rightGroup.firstIndex)
        return leftGroup.firstIndex - rightGroup.firstIndex;
      if (left.family.page !== right.family.page)
        return left.family.page - right.family.page;
      if (left.family.numbered !== right.family.numbered)
        return left.family.numbered ? 1 : -1;
      if (left.family.total !== right.family.total)
        return left.family.total - right.family.total;
      return left.index - right.index;
    })
    .map(({ item }) => item);
}

function visibleDashboardCount(items: readonly { readonly name: string }[]) {
  if (items.length <= VISIBLE_DASHBOARDS) return items.length;
  let count = VISIBLE_DASHBOARDS;
  const boundaryGroup = dashboardPageFamily(items[count - 1]!.name).key;
  while (
    count < items.length &&
    dashboardPageFamily(items[count]!.name).key === boundaryGroup
  ) {
    count += 1;
  }
  return count;
}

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
  const items = orderDashboardPages(query.data?.items ?? []);
  const activeIndex = items.findIndex((item) => item.id === activeDashboardId);
  const visibleCount = visibleDashboardCount(items);
  // Keep the open dashboard visible even when it sits in the collapsed part.
  const showAll = expanded || activeIndex >= visibleCount;
  const visible = showAll ? items : items.slice(0, visibleCount);
  const hidden = items.length - visibleCount;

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
                    href={hrefFor(item.id)}
                    aria-current={
                      item.id === activeDashboardId ? "page" : undefined
                    }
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
                  <Link
                    href={hrefFor("new")}
                    aria-current={
                      activeDashboardId === "new" ? "page" : undefined
                    }
                  >
                    <RiAddLine />
                    <span>{createLabel}</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
            {hidden > 0 && activeIndex < visibleCount ? (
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
    ...canvasDashboardDetailQueryOptions(userId, dashboardId ?? ""),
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

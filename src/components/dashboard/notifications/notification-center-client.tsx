import { createElement, useEffect, useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  type RemixiconComponentType,
  RiAlertLine,
  RiCheckDoubleLine,
  RiFileList3Line,
  RiFilterOffLine,
  RiInboxLine,
  RiMailUnreadLine,
  RiNotification3Line,
  RiRefreshLine,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { type NotificationCenterInitialData } from "@/lib/dashboard/management-data";
import { notificationCenterQueryOptions } from "@/lib/dashboard/management-query-options";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { type NotificationMessageData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { NO_NOTIFICATION_PLACES } from "@/lib/notifications/links";
import { usePathname, useRouter, useSearchParams } from "@/lib/router";

import { NotificationList } from "./notification-list";

interface NotificationCenterClientProps {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  teamId?: string;
  initialData?: NotificationCenterInitialData | null;
  deferredData?: Promise<NotificationCenterInitialData | null> | null;
  deferredRuleId?: string;
}
type NotificationTab = "all" | "unread" | "attention" | "report";
const NOTIFICATION_TABS: readonly NotificationTab[] = [
  "all",
  "unread",
  "attention",
  "report",
];
const MESSAGE_TYPE_FILTERS = [
  "all",
  "report",
  "milestone",
  "threshold",
  "change",
  "health",
  "insight",
  "test",
] as const;
const SEVERITY_FILTERS = [
  "all",
  "info",
  "success",
  "warning",
  "critical",
] as const;
function dictionaryLabel<T extends Record<string, string>>(
  labels: T,
  value: string,
): string {
  if (value in labels) return labels[value as keyof T];
  return value;
}
function isUnread(item: NotificationMessageData): boolean {
  return item.readAt === null;
}
function isReport(item: NotificationMessageData): boolean {
  return item.type === "report";
}
function countForTab(
  messagesList: NotificationMessageData[],
  tab: NotificationTab,
): number {
  if (tab === "all") return messagesList.length;
  if (tab === "unread") return messagesList.filter(isUnread).length;
  if (tab === "attention") {
    return messagesList.filter(
      (item) => item.requiresAttention && isUnread(item),
    ).length;
  }
  return messagesList.filter(isReport).length;
}
function tabIcon(tab: NotificationTab): RemixiconComponentType {
  if (tab === "unread") return RiMailUnreadLine;
  if (tab === "attention") return RiAlertLine;
  if (tab === "report") return RiFileList3Line;
  return RiInboxLine;
}
export function NotificationCenterClient({
  locale,
  messages,
  userId,
  teamId,
  initialData = null,
  deferredData,
  deferredRuleId = "",
}: NotificationCenterClientProps) {
  const copy = messages.notificationCenter;
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const ruleIdFilter = searchParams.get("ruleId")?.trim() || "";
  const [activeTab, setActiveTab] = useState<NotificationTab>("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [severityFilter, setSeverityFilter] = useState("all");
  // Read by now, but they stay where they were opened.
  const [openedIds, setOpenedIds] = useState<ReadonlySet<string>>(new Set());
  const [markingAll, setMarkingAll] = useState(false);
  const markingIds = useRef(new Set<string>());
  const messagesQueryKey = useMemo(
    () =>
      [
        "dashboard",
        "notification-messages",
        teamId ?? "",
        ruleIdFilter,
        locale,
        userId,
      ] as const,
    [locale, ruleIdFilter, teamId, userId],
  );
  const messagesQuery = useQuery({
    ...notificationCenterQueryOptions(
      userId,
      locale,
      teamId,
      ruleIdFilter,
      ruleIdFilter === deferredRuleId ? deferredData : null,
    ),
    initialData:
      initialData && !ruleIdFilter
        ? {
            messages: initialData.messages,
            places: initialData.places,
            unreadAttentionCount: initialData.unreadAttentionCount,
          }
        : undefined,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const messagesList = useMemo(
    () => messagesQuery.data?.messages ?? [],
    [messagesQuery.data?.messages],
  );
  const unreadAttentionCount = messagesQuery.data?.unreadAttentionCount ?? 0;
  const loading = messagesQuery.isPending;

  const filteredMessages = useMemo(() => {
    return messagesList.filter((item) => {
      if (typeFilter !== "all" && item.type !== typeFilter) return false;
      if (severityFilter !== "all" && item.severity !== severityFilter) {
        return false;
      }
      const isWaiting = isUnread(item) || openedIds.has(item.id);
      if (activeTab === "unread") return isWaiting;
      if (activeTab === "attention") return item.requiresAttention && isWaiting;
      if (activeTab === "report") return isReport(item);
      return true;
    });
  }, [activeTab, messagesList, openedIds, severityFilter, typeFilter]);

  const unreadCount = useMemo(
    () => messagesList.filter(isUnread).length,
    [messagesList],
  );

  const bodyState = loading
    ? "loading"
    : messagesQuery.isError && !messagesQuery.data
      ? "error"
      : filteredMessages.length === 0
        ? `empty:${activeTab}`
        : `${activeTab}:${typeFilter}:${severityFilter}:${ruleIdFilter}`;

  useEffect(() => {
    if (messagesQuery.isError) toast.error(copy.loadFailed);
  }, [copy.loadFailed, messagesQuery.errorUpdatedAt, messagesQuery.isError]);

  function clearRuleFilter() {
    const next = new URLSearchParams(searchParams.toString());
    next.delete("ruleId");
    const query = next.toString();
    router.push(query ? `${pathname}?${query}` : pathname);
  }

  function selectTab(tab: NotificationTab) {
    setActiveTab(tab);
    setOpenedIds(new Set());
  }

  async function handleOpen(target: NotificationMessageData) {
    // Those of others can be looked at, but only they have read them.
    if (!isUnread(target) || target.userId !== userId) return;
    const messageId = target.id;
    if (markingIds.current.has(messageId)) return;
    markingIds.current.add(messageId);
    setOpenedIds((current) => new Set(current).add(messageId));
    try {
      const updated = await requestAdminService<NotificationMessageData | null>(
        `notifications/${encodeURIComponent(messageId)}`,
        {
          method: "PATCH",
          body: { read: true, locale },
        },
      );
      queryClient.setQueryData(
        messagesQueryKey,
        (current: typeof messagesQuery.data) => {
          if (!current) return current;
          // A refresh in the meantime has counted it already.
          const isCounted = current.messages.some(
            (item) =>
              item.id === messageId && item.requiresAttention && isUnread(item),
          );
          return {
            ...current,
            messages: current.messages.map((item) =>
              item.id === messageId && updated ? updated : item,
            ),
            unreadAttentionCount: isCounted
              ? Math.max(0, current.unreadAttentionCount - 1)
              : current.unreadAttentionCount,
          };
        },
      );
    } catch {
      toast.error(copy.markReadFailed);
    } finally {
      markingIds.current.delete(messageId);
    }
  }

  async function handleReadAll() {
    if (markingAll) return;
    setMarkingAll(true);
    try {
      await requestAdminService<{ updated: number }>("notifications/read-all", {
        method: "PATCH",
        body: { teamId, read: true },
      });
      await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
      toast.success(copy.markAllReadSuccess);
    } catch {
      toast.error(copy.markAllReadFailed);
    } finally {
      setMarkingAll(false);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeading
        title={copy.title}
        subtitle={copy.subtitle}
        actions={
          <>
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className="w-40">
                <SelectValue aria-label={copy.typeFilterLabel} />
              </SelectTrigger>
              <SelectContent>
                {MESSAGE_TYPE_FILTERS.map((type) => (
                  <SelectItem key={type} value={type}>
                    {type === "all"
                      ? copy.allTypes
                      : dictionaryLabel(copy.messageTypes, type)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={severityFilter} onValueChange={setSeverityFilter}>
              <SelectTrigger className="w-40">
                <SelectValue aria-label={copy.severityFilterLabel} />
              </SelectTrigger>
              <SelectContent>
                {SEVERITY_FILTERS.map((severity) => (
                  <SelectItem key={severity} value={severity}>
                    {severity === "all"
                      ? copy.allSeverities
                      : dictionaryLabel(copy.severities, severity)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              onClick={handleReadAll}
              disabled={markingAll || unreadCount === 0}
            >
              {markingAll ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RiCheckDoubleLine data-icon="inline-start" />
              )}
              <span>{copy.markAllRead}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={loading}
              onClick={() => void messagesQuery.refetch()}
            >
              <span className="inline-flex size-4 shrink-0 items-center justify-center">
                {loading ? <Spinner /> : <RiRefreshLine />}
              </span>
              <AutoResizer
                initial={false}
                animateWidth
                animateHeight={false}
                className="inline-flex shrink-0 items-center"
              >
                <AutoTransition
                  className="inline-block"
                  duration={0.2}
                  type="fade"
                  initial={false}
                  presenceMode="wait"
                  customVariants={{
                    initial: { opacity: 0 },
                    animate: { opacity: 1 },
                    exit: { opacity: 0 },
                  }}
                >
                  <span key={loading ? "loading" : "refresh"}>
                    {loading ? messages.common.loading : copy.refresh}
                  </span>
                </AutoTransition>
              </AutoResizer>
            </Button>
          </>
        }
      />

      <MetricSummaryGrid
        items={NOTIFICATION_TABS.map((tab) => ({
          id: tab,
          icon: createElement(tabIcon(tab)),
          label: copy.tabs[tab],
          value: String(
            tab === "attention"
              ? unreadAttentionCount
              : countForTab(messagesList, tab),
          ),
          detail: copy.tabDescriptions[tab],
          detailLoadingIndicator: "none",
          loading,
          ...(messagesQuery.isError && !messagesQuery.data
            ? { value: "—" }
            : {}),
          onClick: () => selectTab(tab),
          pressed: activeTab === tab,
        }))}
      />

      {ruleIdFilter ? (
        <Card>
          <CardContent className="flex flex-col gap-3 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="font-medium">{copy.ruleFilterActive}</p>
              <p className="break-all text-xs text-muted-foreground">
                {ruleIdFilter}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={clearRuleFilter}
            >
              <RiFilterOffLine data-icon="inline-start" />
              <span>{copy.ruleFilterClear}</span>
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <AutoResizer initial={false}>
        <AutoTransition
          transitionKey={bodyState}
          initial={false}
          duration={0.18}
          type="fade"
          presenceMode="wait"
        >
          {loading ? (
            <Card key="loading">
              <CardContent className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                <Spinner className="mr-2 size-4" />
                {copy.loading}
              </CardContent>
            </Card>
          ) : messagesQuery.isError && !messagesQuery.data ? (
            <Card key="error">
              <CardContent className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                {copy.loadFailed}
              </CardContent>
            </Card>
          ) : filteredMessages.length === 0 ? (
            <Card key="empty">
              <CardContent className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground">
                <RiNotification3Line className="size-8 text-muted-foreground/70" />
                <p>{copy.empty}</p>
              </CardContent>
            </Card>
          ) : (
            <NotificationList
              key="messages"
              items={filteredMessages}
              places={messagesQuery.data?.places ?? NO_NOTIFICATION_PLACES}
              locale={locale}
              messages={messages}
              onOpen={(item) => void handleOpen(item)}
            />
          )}
        </AutoTransition>
      </AutoResizer>
    </div>
  );
}

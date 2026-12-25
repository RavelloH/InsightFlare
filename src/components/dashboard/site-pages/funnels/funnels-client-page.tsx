import { useCallback, useMemo, useState } from "react";
import { DetailDrawer } from "@insightflare/product-ui/detail-drawer";
import { useInfiniteTableSentinel } from "@insightflare/product-ui/tables";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiFilterLine,
} from "@remixicon/react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import {
  ResourceEmptyPreview,
  ResourceEmptyState,
} from "@/components/dashboard/common/resource-empty-state";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import {
  analysisReadKey,
  useCardReadGroups,
} from "@/components/dashboard/site-pages/common/use-card-read-groups";
import { useDashboardQuery } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import {
  createFunnel,
  deleteFunnel,
  fetchFunnelDetail,
  fetchFunnels,
  updateFunnel,
} from "@/lib/dashboard/client/data/index";
import {
  pushUrlWithoutNavigation,
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import { onboardingPreview } from "@/lib/dashboard/onboarding-preview";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  FunnelDefinition,
  FunnelStep,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  FunnelCard,
  FunnelCardSkeleton,
  funnelDetailQueryKey,
} from "./funnel-card";
import { FunnelDetail } from "./funnel-detail";
import { FunnelEditor } from "./funnel-editor";
interface FunnelsClientPageProps {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly canManage?: boolean;
}
function detailTarget(
  pathname: string,
  searchParams: URLSearchParams,
  funnelId: string,
) {
  const params = new URLSearchParams(searchParams.toString());
  params.set(DETAIL_QUERY_PARAM, funnelId);
  return `${pathname}?${serializeDashboardSearchParams(params)}`;
}
function FunnelListLoading({
  locale,
  labels,
  descriptionMessages,
  canManage,
}: {
  readonly locale: Locale;
  readonly labels: AppMessages["funnels"];
  readonly descriptionMessages: AppMessages;
  readonly canManage: boolean;
}) {
  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-2">
      {Array.from({ length: 4 }, (_, index) => (
        <FunnelCardSkeleton
          key={index}
          locale={locale}
          labels={labels}
          descriptionMessages={descriptionMessages}
          canManage={canManage}
        />
      ))}
    </div>
  );
}
function FunnelDetailDrawer({
  locale,
  labels,
  descriptionMessages,
  siteId,
  pathname,
  funnel,
  funnelId,
  listPending,
  window,
  filters,
  filterKey,
  comparisonQuery,
  comparisonLabel,
  canManage,
  onEdit,
  onDelete,
}: {
  readonly locale: Locale;
  readonly labels: AppMessages["funnels"];
  readonly descriptionMessages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly funnel?: FunnelDefinition;
  readonly funnelId: string;
  readonly listPending: boolean;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly filterKey: string;
  readonly comparisonQuery?: DashboardComparisonQuery | null;
  readonly comparisonLabel?: string;
  readonly canManage: boolean;
  readonly onEdit: (funnel: FunnelDefinition) => void;
  readonly onDelete: (funnel: FunnelDefinition) => void;
}) {
  const comparisonFilterKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  const detail = useQuery({
    queryKey: funnel
      ? funnelDetailQueryKey(siteId, funnel, window, filterKey)
      : [
          "dashboard",
          "funnel-detail",
          siteId,
          funnelId,
          window.from,
          window.to,
          window.timeZone,
          filterKey,
        ],
    queryFn: ({ signal }) =>
      fetchFunnelDetail(siteId, funnelId, window, filters, { signal }),
    enabled: !listPending && Boolean(funnelId),
  });
  const comparisonDetail = useQuery({
    queryKey:
      funnel && comparisonQuery
        ? funnelDetailQueryKey(
            siteId,
            funnel,
            comparisonQuery.window,
            comparisonFilterKey,
          )
        : [
            "dashboard",
            "funnel-detail-comparison-disabled",
            siteId,
            funnelId,
            comparisonQuery?.window.from ?? "none",
            comparisonQuery?.window.to ?? "none",
            comparisonQuery?.window.timeZone ?? "none",
            comparisonFilterKey,
          ],
    queryFn: ({ signal }) => {
      if (!comparisonQuery) {
        throw new Error("Comparison query is not enabled");
      }
      return fetchFunnelDetail(
        siteId,
        funnelId,
        comparisonQuery.window,
        comparisonQuery.filters,
        { signal },
      );
    },
    enabled: !listPending && Boolean(funnelId && comparisonQuery),
  });
  return (
    <FunnelDetail
      locale={locale}
      labels={labels}
      descriptionMessages={descriptionMessages}
      payload={detail.data}
      comparisonAnalysis={comparisonDetail.data?.data.analysis}
      funnel={funnel}
      loading={detail.isFetching || !detail.data}
      comparisonLoading={
        Boolean(comparisonQuery) &&
        (comparisonDetail.isFetching || !comparisonDetail.data)
      }
      comparisonLabel={comparisonLabel}
      error={detail.isError}
      canManage={canManage}
      onEdit={onEdit}
      onDelete={onDelete}
      siteId={siteId}
      pathname={pathname}
      window={window}
      filters={filters}
    />
  );
}
export function FunnelsClientPage(props: FunnelsClientPageProps) {
  const labels = props.messages.funnels;
  if (onboardingPreview("resources"))
    return (
      <ResourceEmptyPreview
        pageTitle={labels.title}
        pageDescription={labels.subtitle}
        title={labels.empty}
        description={labels.emptyHint}
        icon={<RiFilterLine className="size-6" />}
        actionLabel={props.canManage ? labels.create : undefined}
        previewLabel={props.messages.onboarding.preview}
      />
    );
  return <FunnelsClientPageContent {...props} />;
}
function FunnelsClientPageContent({
  locale,
  messages,
  siteId,
  pathname,
  canManage = false,
}: FunnelsClientPageProps) {
  const labels = messages.funnels;
  const { filters, window: timeWindow } = useDashboardQuery() as {
    filters: FilterDocument;
    window: TimeWindow;
  };
  const searchParams = useLiveSearchParams();
  const detailId = searchParams.get(DETAIL_QUERY_PARAM)?.trim() ?? "";
  const queryClient = useQueryClient();
  const filterKey = useMemo(() => filterQueryKey(filters), [filters]);
  const comparisonQuery = useDashboardComparisonQuery(timeWindow, filters);
  const comparisonLabel = dashboardComparisonLabel(messages, comparisonQuery);
  const listKey = useMemo(
    () => ["dashboard", "funnels", siteId] as const,
    [siteId],
  );
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<FunnelDefinition | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FunnelDefinition | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const list = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchFunnels(siteId, { limit: 50, cursor: pageParam, signal }),
    enabled: typeof window !== "undefined",
    getNextPageParam: (lastPage) =>
      lastPage.data.pagination.hasMore
        ? (lastPage.data.pagination.nextCursor ?? undefined)
        : undefined,
  });
  const funnels = list.data?.pages.flatMap((page) => page.data.items) ?? [];
  const cardReads = useCardReadGroups({
    ids: funnels.map((funnel) => funnel.id),
    // A drawer reads its own analysis, so the cards behind it wait.
    readKey: detailId
      ? null
      : analysisReadKey(timeWindow, filterKey, comparisonQuery),
    queryKey: ["dashboard", "funnel-detail", siteId],
    // The server merges only reads without filters, and the cards also read the
    // comparison, which can have its own.
    mergeable: !filters.root && !comparisonQuery?.filters.root,
  });
  const selected = funnels.find((funnel) => funnel.id === detailId);
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = list;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const loadMoreSentinelRef = useInfiniteTableSentinel({
    enabled: Boolean(hasNextPage && !isFetchingNextPage),
    onReachEnd: loadMore,
  });

  const openDetail = useCallback(
    (id: string) => {
      pushUrlWithoutNavigation(detailTarget(pathname, searchParams, id));
    },
    [pathname, searchParams],
  );
  const closeDetail = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    params.delete(DETAIL_QUERY_PARAM);
    const query = serializeDashboardSearchParams(params);
    replaceUrlWithoutNavigation(query ? `${pathname}?${query}` : pathname);
  }, [pathname]);
  const openCreate = useCallback(() => {
    setEditing(null);
    setEditorOpen(true);
  }, []);
  const openEdit = useCallback(
    (funnel: FunnelDefinition) => {
      closeDetail();
      setEditing(funnel);
      setEditorOpen(true);
    },
    [closeDetail],
  );

  const save = useCallback(
    async (input: {
      name: string;
      progressionScope: "session" | "visitor";
      conversionWindowMs: number | null;
      steps: FunnelStep[];
    }) => {
      setSaving(true);
      try {
        const payload = editing
          ? await updateFunnel(siteId, editing.id, input)
          : await createFunnel(siteId, input);
        await queryClient.invalidateQueries({ queryKey: listKey });
        if (editing) {
          await queryClient.invalidateQueries({
            queryKey: ["dashboard", "funnel-detail", siteId, editing.id],
          });
        }
        setEditorOpen(false);
        setEditing(null);
        toast.success(editing ? labels.updatedSuccess : labels.created);
        if (!editing) openDetail(payload.data.funnel.id);
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : labels.saveFailed,
        );
      } finally {
        setSaving(false);
      }
    },
    [
      editing,
      labels.created,
      labels.saveFailed,
      labels.updatedSuccess,
      listKey,
      openDetail,
      queryClient,
      siteId,
    ],
  );

  const remove = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteFunnel(siteId, deleteTarget.id);
      await queryClient.invalidateQueries({ queryKey: listKey });
      queryClient.removeQueries({
        queryKey: ["dashboard", "funnel-detail", siteId, deleteTarget.id],
      });
      if (detailId === deleteTarget.id) closeDetail();
      setDeleteTarget(null);
      toast.success(labels.deleted);
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : labels.deleteFailed,
      );
    } finally {
      setDeleting(false);
    }
  }, [
    closeDetail,
    deleteTarget,
    detailId,
    labels.deleteFailed,
    labels.deleted,
    listKey,
    queryClient,
    siteId,
  ]);

  return (
    <div className="min-w-0 max-w-full space-y-6">
      <div className="flex min-w-0 items-center justify-between gap-4">
        <PageHeading
          title={messages.funnels.title}
          subtitle={messages.funnels.subtitle}
        />
        {canManage ? (
          <Button type="button" className="shrink-0" onClick={openCreate}>
            <RiAddLine data-icon="inline-start" /> {labels.create}
          </Button>
        ) : null}
      </div>

      <AutoTransition
        initial={false}
        transitionKey={
          list.isPending
            ? "loading"
            : list.isError
              ? "error"
              : funnels.length === 0
                ? "empty"
                : "ready"
        }
        duration={0.18}
        type="fade"
        presenceMode="wait"
        className="min-w-0"
      >
        {list.isPending ? (
          <FunnelListLoading
            locale={locale}
            labels={labels}
            descriptionMessages={messages}
            canManage={canManage}
          />
        ) : list.isError ? (
          <Card>
            <CardContent className="p-6 text-center text-muted-foreground">
              {labels.loadError}
            </CardContent>
          </Card>
        ) : funnels.length === 0 ? (
          <ResourceEmptyState
            title={labels.empty}
            description={labels.emptyHint}
            icon={<RiFilterLine className="size-6" />}
            actionLabel={labels.create}
            onCreate={canManage ? openCreate : undefined}
          />
        ) : (
          <div
            ref={cardReads.gridRef}
            className="grid min-w-0 items-stretch gap-4 md:grid-cols-2"
          >
            {funnels.map((funnel) => (
              <FunnelCard
                key={funnel.id}
                active={cardReads.isActive(funnel.id)}
                locale={locale}
                labels={labels}
                descriptionMessages={messages}
                siteId={siteId}
                funnel={funnel}
                window={timeWindow}
                filters={filters}
                filterKey={filterKey}
                comparisonQuery={comparisonQuery}
                canManage={canManage}
                onOpen={() => openDetail(funnel.id)}
                onEdit={() => openEdit(funnel)}
                onDelete={() => setDeleteTarget(funnel)}
              />
            ))}
          </div>
        )}
      </AutoTransition>

      {funnels.length > 0 ? (
        <div
          ref={loadMoreSentinelRef}
          aria-hidden="true"
          className="h-px w-full"
        />
      ) : null}

      <FunnelEditor
        open={editorOpen}
        funnel={editing}
        labels={labels}
        messages={messages}
        siteId={siteId}
        window={timeWindow}
        submitting={saving}
        onOpenChange={(open) => {
          if (!saving) setEditorOpen(open);
        }}
        onSubmit={save}
      />

      {detailId ? (
        <DetailDrawer
          ariaLabel={messages.funnels.title}
          drawerKey={`funnel:${detailId}`}
          open
          onOpenChange={(open) => {
            if (!open) closeDetail();
          }}
        >
          <FunnelDetailDrawer
            locale={locale}
            labels={labels}
            descriptionMessages={messages}
            siteId={siteId}
            pathname={pathname}
            funnel={selected}
            funnelId={detailId}
            listPending={list.isPending}
            window={timeWindow}
            filters={filters}
            filterKey={filterKey}
            comparisonQuery={comparisonQuery}
            comparisonLabel={comparisonLabel}
            canManage={canManage}
            onEdit={openEdit}
            onDelete={setDeleteTarget}
          />
        </DetailDrawer>
      ) : null}

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiDeleteBinLine}>
              {labels.deleteTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {labels.deleteDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              <RiCloseLine /> {labels.cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void remove();
              }}
            >
              {deleting ? <Spinner /> : <RiDeleteBinLine />}{" "}
              {labels.deleteConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

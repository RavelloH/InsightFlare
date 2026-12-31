import { useState } from "react";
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
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { DataTableSwitch } from "@insightflare/ui/data-table-switch";
import { Label } from "@insightflare/ui/label";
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
import { Switch } from "@insightflare/ui/switch";
import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import {
  RiCheckboxCircleLine,
  RiDatabase2Line,
  RiEditLine,
  RiEyeLine,
  RiRefreshLine,
  RiSpeedUpLine,
  RiTimeLine,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { SmartIndexActivity } from "@/components/dashboard/admin/smart-index-activity";
import { SmartIndexDetail } from "@/components/dashboard/admin/smart-index-detail";
import { numberFormat } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type {
  PayloadIndexPolicy,
  SmartIndexDiagnostics,
  SmartIndexSample,
  SmartIndexStatus,
} from "@/lib/edge/events/smart-index-diagnostics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

type Candidate = SmartIndexDiagnostics["candidates"][number];
const POLICIES: readonly PayloadIndexPolicy[] = ["auto", "pinned", "disabled"];
const STATUS_TABS = [
  "all",
  "candidate",
  "evaluating",
  "effective",
  "deprecated",
] as const;
const rowKey = (row: Candidate) => [row.id, row.firstObservedAt].join(".");

export function SmartIndexClient({
  locale,
  messages,
  userId,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.managementPages.smartIndex;
  const [afterId, setAfterId] = useState(0);
  const [status, setStatus] = useState<SmartIndexStatus | "all">("all");
  const [busy, setBusy] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [samples, setSamples] = useState<Record<string, SmartIndexSample>>({});
  const queryClient = useQueryClient();
  const diagnostics = useQuery({
    queryKey: ["dashboard", "smart-index", userId, afterId, status],
    enabled: typeof window !== "undefined",
    queryFn: ({ signal }) =>
      requestAdminService<SmartIndexDiagnostics>("smart-index", {
        params: status === "all" ? { afterId } : { afterId, status },
        signal,
      }),
  });
  const data = diagnostics.data;
  const rows = data?.candidates ?? [];
  const selected = rows.find((row) => rowKey(row) === selectedKey);
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
  });
  const count = (value: number | undefined) =>
    value === undefined ? "—" : numberFormat(locale, value);

  /** The one thing worth knowing about a candidate without opening it. */
  const conclusion = (row: Candidate) => {
    if (row.status === "effective" && row.verifiedPlanUses > 0)
      return t.shortConclusions.verified;
    if (!row.siteAutomatic && row.status !== "effective")
      return t.shortConclusions.paused;
    return t.shortConclusions[row.recommendation];
  };

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
    } catch {
      toast.error(t.updateFailed);
    } finally {
      // Every status tab caches its own copy of the switches and rows.
      await queryClient.invalidateQueries({
        queryKey: ["dashboard", "smart-index", userId],
      });
      setBusy(false);
    }
  }
  const patch = (body: object) =>
    run(() => requestAdminService("smart-index", { method: "PATCH", body }));
  const version = (row: Candidate) => ({
    id: row.id,
    revision: row.revision,
    firstObservedAt: row.firstObservedAt,
  });
  const takeSample = (row: Candidate) =>
    run(async () => {
      const result = await requestAdminService<SmartIndexSample>(
        "smart-index",
        { method: "POST", body: version(row) },
      );
      setSamples((previous) => ({ ...previous, [rowKey(row)]: result }));
    });

  return (
    <div className="space-y-5">
      <PageHeading
        title={messages.managementNav.smartIndex}
        subtitle={t.subtitle}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="gap-2"
              disabled={diagnostics.isFetching}
              onClick={() => void diagnostics.refetch()}
            >
              {diagnostics.isFetching ? (
                <Spinner className="size-4" />
              ) : (
                <RiRefreshLine className="size-4" />
              )}
              {t.refresh}
            </Button>
          </>
        }
      />

      <Card>
        <CardContent className="flex items-center justify-between gap-3">
          <div className="space-y-1">
            <Label htmlFor="smart-index-enabled">{t.enable}</Label>
            <p role="status" className="text-xs text-muted-foreground">
              {data ? (data.enabled ? t.on : t.off) : null}
            </p>
          </div>
          <Switch
            id="smart-index-enabled"
            checked={data?.enabled ?? false}
            disabled={!data || busy}
            onCheckedChange={(enabled) => {
              if (!enabled && data?.summary.built) setConfirmingOff(true);
              else void patch({ enabled });
            }}
          />
        </CardContent>
      </Card>

      <MetricSummaryGrid
        items={[
          {
            id: "effective",
            icon: <RiCheckboxCircleLine />,
            label: t.effectiveIndexes,
            loading: diagnostics.isPending,
            value: count(data?.summary.effective),
            detail: data
              ? `${t.builtIndexes}: ${count(data.summary.built)}`
              : "",
          },
          {
            id: "evaluating",
            icon: <RiTimeLine />,
            label: t.evaluatingIndexes,
            loading: diagnostics.isPending,
            value: count(data?.summary.evaluating),
            detail: data
              ? `${t.candidates}: ${count(data.summary.candidates)}`
              : "",
          },
          {
            id: "saved",
            icon: <RiSpeedUpLine />,
            label: t.savedRows,
            loading: diagnostics.isPending,
            value: count(data?.summary.saved),
            detail: t.savedRowsDetail,
          },
          {
            id: "writes",
            icon: <RiEditLine />,
            label: t.buildWrites,
            loading: diagnostics.isPending,
            value: count(data?.summary.writes),
            detail: t.buildWritesDetail,
          },
        ]}
      />

      <SmartIndexActivity locale={locale} t={t} activity={data?.activity} />

      <Card>
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiDatabase2Line className="size-4" />
            {t.listTitle}
          </CardTitle>
          <CardDescription>
            {data
              ? formatI18nTemplate(t.limits, {
                  days: data.limits.observationDays,
                  database: data.limits.candidatesPerDatabase,
                  site: data.limits.candidatesPerSite,
                })
              : null}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Tabs
            value={status}
            onValueChange={(value) => {
              setStatus(value as SmartIndexStatus | "all");
              setAfterId(0);
            }}
          >
            <TabsList>
              {STATUS_TABS.map((value) => (
                <TabsTrigger key={value} value={value}>
                  {value === "all" ? t.all : t.logical[value]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <DataTableSwitch
            loading={diagnostics.isPending}
            hasContent={rows.length > 0}
            loadingLabel={messages.common.loading}
            emptyLabel={diagnostics.isError ? t.loadFailed : t.empty}
            colSpan={10}
            header={
              <TableRow>
                <TableHead>{t.project}</TableHead>
                <TableHead>{t.event}</TableHead>
                <TableHead>{t.path}</TableHead>
                <TableHead>{t.status}</TableHead>
                <TableHead>{t.conclusion}</TableHead>
                <TableHead className="text-right">{t.requests}</TableHead>
                <TableHead className="text-right">{t.rowsRead}</TableHead>
                <TableHead>{t.lastObserved}</TableHead>
                <TableHead>{t.policy}</TableHead>
                <TableHead>{t.actions}</TableHead>
              </TableRow>
            }
            rows={rows.map((row) => (
              <TableRow key={rowKey(row)}>
                <TableCell>{row.siteName}</TableCell>
                <TableCell>
                  {row.eventName}
                  {row.systemEvent ? (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t.systemEvent}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell>
                  <code className="text-xs">{row.path}</code>
                </TableCell>
                <TableCell>
                  <Badge
                    variant={
                      row.status === "effective" ? "secondary" : "outline"
                    }
                  >
                    {t.logical[row.status]}
                  </Badge>
                  {row.physicalStatus === "ready" ||
                  row.physicalStatus === "absent" ? null : (
                    <span className="ml-2 text-muted-foreground">
                      {t.physical[row.physicalStatus]}
                    </span>
                  )}
                </TableCell>
                <TableCell
                  className="max-w-56 truncate text-muted-foreground"
                  title={
                    row.siteAutomatic
                      ? t.recommendations[row.recommendation]
                      : t.sitePaused
                  }
                >
                  {conclusion(row)}
                </TableCell>
                <TableCell className="text-right font-mono">
                  {count(row.recent.requests)}
                </TableCell>
                <TableCell className="text-right font-mono">
                  {count(row.recent.rowsRead)}
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {row.lastObservedAt === null
                    ? "—"
                    : time.format(row.lastObservedAt)}
                </TableCell>
                <TableCell>
                  <Select
                    value={row.policy}
                    disabled={busy}
                    onValueChange={(policy) => {
                      if (POLICIES.includes(policy as PayloadIndexPolicy))
                        void patch({ ...version(row), policy });
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={`${t.policy}: ${row.path}`}
                      className="min-w-28"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {POLICIES.map((policy) => (
                        <SelectItem key={policy} value={policy}>
                          {t.policies[policy]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </TableCell>
                <TableCell>
                  <TableActionButton
                    label={`${t.view}: ${row.eventName} ${row.path}`}
                    onClick={() => {
                      setSelectedKey(rowKey(row));
                      setDrawerOpen(true);
                    }}
                  >
                    <RiEyeLine className="size-4" />
                  </TableActionButton>
                </TableCell>
              </TableRow>
            ))}
          />
          {afterId > 0 || data?.nextCursor != null ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={afterId === 0}
                onClick={() => setAfterId(0)}
              >
                {t.first}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={data?.nextCursor == null}
                onClick={() => {
                  if (data?.nextCursor != null) setAfterId(data.nextCursor);
                }}
              >
                {t.next}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <SmartIndexDetail
        locale={locale}
        t={t}
        row={selected}
        sample={samples[selectedKey]}
        busy={busy}
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        onSample={(row) => void takeSample(row)}
        onToggleSite={(row) =>
          void patch({ siteId: row.siteId, automatic: !row.siteAutomatic })
        }
      />

      <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t.disableTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {t.disableDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void patch({ enabled: false })}>
              {t.disableConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

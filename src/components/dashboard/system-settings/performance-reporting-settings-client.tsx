import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { RiArrowDownSLine, RiArrowRightUpLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { PerformanceReportingConfig } from "@/lib/performance-reporting-config";
export function PerformanceReportingSettingsClient({
  messages,
  locale,
  userId,
}: {
  messages: AppMessages;
  locale: Locale;
  userId: string;
}) {
  const t = messages.systemSettings.performanceReporting;
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const config = useQuery({
    queryKey: ["dashboard", "performance-reporting-config", userId],
    queryFn: ({ signal }) =>
      requestAdminService<PerformanceReportingConfig>(
        "performance-reporting-config",
        { signal },
      ),
  });
  async function update(enabled: boolean) {
    setSaving(true);
    try {
      await requestAdminService<PerformanceReportingConfig>(
        "performance-reporting-config",
        { method: "PATCH", body: { enabled } },
      );
      await config.refetch();
      toast.success(t.saved);
    } catch {
      toast.error(t.saveFailed);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
        <CardDescription>{t.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="text-sm font-medium">{t.enabled}</div>
            <p className="text-xs text-muted-foreground">{t.frequency}</p>
          </div>
          {config.isPending ? (
            <Spinner />
          ) : (
            <Switch
              aria-label={t.enabled}
              checked={config.data?.enabled ?? false}
              disabled={saving || !config.data || config.isError}
              onCheckedChange={(value) => void update(value)}
            />
          )}
        </div>
        {config.isError ? (
          <p className="text-xs text-destructive">{t.loadFailed}</p>
        ) : config.data?.enabled && !config.data.effective ? (
          <p className="text-xs text-muted-foreground">
            {config.data.reason === "receiver_not_ready"
              ? t.receiverNotReady
              : t.inactive}
          </p>
        ) : null}
        <div className="border-t border-foreground/10 pt-3">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t.privacy}
            <RiArrowDownSLine
              className={
                expanded
                  ? "size-4 rotate-180 transition-transform"
                  : "size-4 transition-transform"
              }
            />
          </button>
          <AutoResizer initial={false} duration={0.24}>
            <AutoTransition
              initial={false}
              transitionKey={expanded ? "open" : "closed"}
              type="fade"
              duration={0.16}
            >
              {expanded ? (
                <div className="space-y-2 pt-3 text-xs text-muted-foreground">
                  <p>{t.included}</p>
                  <p>{t.excluded}</p>
                  <p>{t.destination}</p>
                </div>
              ) : null}
            </AutoTransition>
          </AutoResizer>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-foreground/10 pt-3">
          <p className="text-xs text-muted-foreground">{t.audit}</p>
          <Link
            to="/$locale/app/manage/scheduled-tasks"
            params={{ locale }}
            className="inline-flex items-center gap-1 text-xs text-success-text"
          >
            {t.viewTasks}
            <RiArrowRightUpLine className="size-3.5" />
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}

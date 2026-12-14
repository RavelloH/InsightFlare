import { useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { RiArrowRightUpLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";

import type { AutomaticIssueFeedbackConfig } from "@/lib/automatic-issue-feedback-config";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
export function AutomaticIssueFeedbackSettingsClient({
  messages,
  locale,
  userId,
}: {
  messages: AppMessages;
  locale: Locale;
  userId: string;
}) {
  const t = messages.systemSettings.automaticIssueFeedback;
  const [saving, setSaving] = useState(false);
  const config = useQuery({
    queryKey: ["dashboard", "automatic-issue-feedback-config", userId],
    queryFn: ({ signal }) =>
      requestAdminService<AutomaticIssueFeedbackConfig>(
        "performance-reporting-config",
        { signal },
      ),
  });
  async function update(enabled: boolean) {
    setSaving(true);
    try {
      await requestAdminService<AutomaticIssueFeedbackConfig>(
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
          <p className="text-xs text-muted-foreground">{t.inactive}</p>
        ) : null}
        <div>
          <Disclosure title={t.privacy}>
            <p>{t.included}</p>
          </Disclosure>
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
        </div>
      </CardContent>
    </Card>
  );
}

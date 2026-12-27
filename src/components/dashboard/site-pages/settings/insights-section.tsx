import { useEffect, useMemo, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiCalendarScheduleLine, RiPulseLine } from "@remixicon/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useReportingTimeZone } from "@/components/time-zone-provider";
import {
  buildTimeZoneOptions,
  supportedTimeZones,
} from "@/lib/analytics/time-zone";
import {
  fetchInsights,
  insightKeys,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import { intlLocale, shortDateTime } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { InsightSettings } from "@/lib/insights/api";
import { INSIGHT_RUN_SLOTS, nextInsightRunMs } from "@/lib/insights/calendar";
import { insightDayLabel, insightSlotLabel } from "@/lib/insights/text";

import { SettingsSection, SettingsSwitch } from "./settings-fields";

interface InsightSettingsDraft {
  readonly enabled: boolean;
  readonly timeZone: string;
  /** Undefined until the task has chosen one. */
  readonly runSlot?: number;
}

/** Kept by the page, so switching to another section keeps what was edited. */
export function useInsightSettings(siteId: string, copy: AppMessages) {
  const { timeZone } = useReportingTimeZone();
  const queryClient = useQueryClient();
  const [edits, setEdits] = useState<Partial<InsightSettingsDraft>>({});
  const query = useQuery({
    queryKey: insightKeys.settings(siteId),
    queryFn: async ({ signal }) =>
      (await fetchInsights(siteId, {}, { limit: 1, signal })).settings,
    refetchInterval: ({ state }) => (state.data?.pending ? 15_000 : false),
  });
  // Without settings insights start by themselves with the first data.
  const saved: InsightSettingsDraft = query.data ?? {
    enabled: true,
    timeZone,
  };
  const draft: InsightSettingsDraft = {
    enabled: edits.enabled ?? saved.enabled,
    timeZone: edits.timeZone ?? saved.timeZone,
    runSlot: edits.runSlot ?? saved.runSlot,
  };
  const save = useMutation({
    mutationFn: () => saveInsightSettings(siteId, draft),
    onSuccess: (settings) => {
      queryClient.setQueryData(insightKeys.settings(siteId), settings);
      setEdits({});
      void queryClient.invalidateQueries({
        queryKey: insightKeys.site(siteId),
      });
      toast.success(copy.insights.settings.saved);
    },
    onError: () => toast.error(copy.insights.settings.saveFailed),
  });
  return {
    status: query.isError
      ? ("error" as const)
      : query.isPending
        ? ("loading" as const)
        : ("ready" as const),
    settings: query.data ?? null,
    draft,
    dirty:
      draft.enabled !== saved.enabled ||
      draft.timeZone !== saved.timeZone ||
      draft.runSlot !== saved.runSlot,
    saving: save.isPending,
    edit: (patch: Partial<InsightSettingsDraft>) =>
      setEdits((current) => ({ ...current, ...patch })),
    discard: () => setEdits({}),
    save: () => save.mutate(),
  };
}

export function InsightsSection({
  state,
  disabled,
  locale,
  messages,
}: {
  state: ReturnType<typeof useInsightSettings>;
  disabled: boolean;
  locale: Locale;
  messages: AppMessages;
}) {
  const { draft, settings, edit } = state;
  const copy = messages.insights.settings;
  const { timeZone: accountTimeZone } = useReportingTimeZone();
  // Rendered on the server too, where the time would be another one.
  const [now, setNow] = useState(0);
  useEffect(() => setNow(Date.now()), [settings]);
  const timeZones = useMemo(
    () =>
      buildTimeZoneOptions({
        locale: intlLocale(locale),
        supported: supportedTimeZones(),
        selected: draft.timeZone,
        browser: accountTimeZone,
        timestampMs: now,
      }),
    [accountTimeZone, draft.timeZone, locale, now],
  );
  const { title, description } = messages.siteSettings.sections.insights;
  return (
    <SettingsSection title={title} description={description}>
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiCalendarScheduleLine className="size-4" />
            {copy.scheduleTitle}
          </CardTitle>
          <CardDescription>{copy.scheduleHint}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <SettingsSwitch
            id="insights-enabled"
            label={copy.enable}
            description={copy.enableHint}
            checked={draft.enabled}
            disabled={disabled}
            onCheckedChange={(enabled) => edit({ enabled })}
          />
          <Field className="min-w-0">
            <FieldLabel htmlFor="insights-time">{copy.time}</FieldLabel>
            <Select
              value={draft.runSlot === undefined ? "" : String(draft.runSlot)}
              disabled={disabled}
              onValueChange={(value) => edit({ runSlot: Number(value) })}
            >
              <SelectTrigger id="insights-time" className="w-full min-w-0">
                <SelectValue placeholder={copy.autoTime} />
              </SelectTrigger>
              <SelectContent className="max-h-80">
                {Array.from({ length: INSIGHT_RUN_SLOTS }, (_, slot) => (
                  <SelectItem key={slot} value={String(slot)}>
                    {insightSlotLabel(slot)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{copy.timeHint}</FieldDescription>
          </Field>
          <Field className="min-w-0">
            <FieldLabel htmlFor="insights-time-zone">
              {copy.timeZone}
            </FieldLabel>
            <Select
              value={draft.timeZone}
              disabled={disabled}
              onValueChange={(timeZone) => edit({ timeZone })}
            >
              <SelectTrigger id="insights-time-zone" className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-80">
                {timeZones.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{copy.timeZoneHint}</FieldDescription>
          </Field>
        </CardContent>
      </Card>
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiPulseLine className="size-4" />
            {copy.statusTitle}
          </CardTitle>
          <CardDescription>{copy.statusHint}</CardDescription>
        </CardHeader>
        <CardContent>
          <InsightStatusList
            settings={settings}
            now={now}
            locale={locale}
            messages={messages}
          />
        </CardContent>
      </Card>
    </SettingsSection>
  );
}

function InsightStatusList({
  settings,
  now,
  locale,
  messages,
}: {
  settings: InsightSettings | null;
  now: number;
  locale: Locale;
  messages: AppMessages;
}) {
  const copy = messages.insights.settings;
  const {
    enabled = false,
    timeZone,
    runSlot = 0,
    pending = null,
    lastDay = null,
    lastRunAt = null,
    historyDays = null,
    failed = false,
  } = settings ?? {};
  const time = (value: number) => {
    const formatted = shortDateTime(locale, value, timeZone);
    return timeZone
      ? formatI18nTemplate(copy.timeWithZone, { time: formatted, timeZone })
      : formatted;
  };
  const rows = [
    [
      copy.analyzed,
      lastDay === null ? copy.notAnalyzed : insightDayLabel(locale, lastDay),
    ],
    [copy.lastRun, lastRunAt === null ? copy.never : time(lastRunAt)],
    [
      copy.nextRun,
      enabled && timeZone && now
        ? pending
          ? messages.insights.analyzing
          : time(nextInsightRunMs(now, timeZone, runSlot))
        : copy.never,
    ],
    [
      copy.history,
      historyDays === null
        ? copy.never
        : formatI18nTemplate(copy.historyDays, { count: historyDays }),
    ],
  ] as const;
  return (
    <div className="space-y-4">
      <dl className="space-y-3">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words text-right tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {enabled && failed ? (
        <p role="alert" className="text-destructive">
          {messages.insights.failed}
        </p>
      ) : null}
    </div>
  );
}

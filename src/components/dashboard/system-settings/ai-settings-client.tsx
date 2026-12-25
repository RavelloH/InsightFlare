import { useMemo, useState } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { RiSave3Line, RiSparkling2Line } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  type AiConfigUpdate,
  DEFAULT_AI_DAILY_LIMIT,
  isAiLimit,
  type PublicAiConfig,
} from "@/lib/ai/config";
import { numberFormat } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { AccountUserData } from "@/lib/dashboard-api/contract/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

interface Draft {
  enabled: boolean;
  dailyLimit: string;
  userDailyLimit: string;
  model: string;
}

function draftOf(config: PublicAiConfig): Draft {
  return {
    enabled: config.enabled,
    dailyLimit: String(config.dailyLimit),
    userDailyLimit: String(config.userDailyLimit),
    model: config.model,
  };
}

function limitOf(value: string): number | null {
  const parsed = value.trim() === "" ? Number.NaN : Number(value);
  return isAiLimit(parsed) ? parsed : null;
}

function UsageToday({
  config,
  locale,
  messages,
  userId,
}: {
  config: PublicAiConfig;
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.systemSettings.ai;
  const usage = config.usage;
  const users = useQuery({
    queryKey: ["dashboard", "ai-usage-users", userId],
    queryFn: ({ signal }) =>
      requestAdminService<AccountUserData[]>("users", { signal }),
    enabled: Boolean(usage && usage.entries.length > 0),
  });
  if (!usage)
    return <p className="text-xs text-muted-foreground">{t.usageFailed}</p>;
  const amount = (value: number) =>
    numberFormat(locale, Math.round(value * 10) / 10);
  const userName = (id: string) => {
    const user = users.data?.find((item) => item.id === id);
    return user ? user.name || user.username || user.email : id;
  };
  const features: Record<string, string> = t.features;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{t.usageTitle}</h3>
        <p className="text-xs tabular-nums text-muted-foreground">
          {formatI18nTemplate(t.usageTotal, {
            used: amount(usage.usedNeurons + usage.reservedNeurons),
            limit: amount(config.dailyLimit),
          })}
        </p>
      </div>
      {usage.providerExhausted ? (
        <p role="status" className="text-xs text-warning-text">
          {t.providerExhausted}
        </p>
      ) : null}
      {usage.entries.length === 0 ? (
        <p className="border border-dashed p-4 text-center text-xs text-muted-foreground">
          {t.usageEmpty}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-muted-foreground">
                <th className="py-2.5 pe-6 text-start font-medium">{t.user}</th>
                <th className="py-2.5 pe-6 text-start font-medium">
                  {t.feature}
                </th>
                <th className="py-2.5 pe-6 text-start font-medium">
                  {t.model}
                </th>
                <th className="py-2.5 pe-6 text-end font-medium">
                  {t.requests}
                </th>
                <th className="py-2.5 text-end font-medium">{t.neurons}</th>
              </tr>
            </thead>
            <tbody>
              {usage.entries.map((entry) => (
                <tr
                  key={`${entry.userId}:${entry.feature}:${entry.model}`}
                  className="border-b last:border-b-0"
                >
                  <td className="break-all py-2.5 pe-6">
                    <bdi>{userName(entry.userId)}</bdi>
                  </td>
                  <td className="py-2.5 pe-6">
                    {features[entry.feature] ?? entry.feature}
                  </td>
                  <td className="py-2.5 pe-6">
                    {config.models.find((model) => model.id === entry.model)
                      ?.label ?? entry.model}
                  </td>
                  <td className="py-2.5 pe-6 text-end tabular-nums">
                    {numberFormat(locale, entry.requests)}
                  </td>
                  <td className="py-2.5 text-end tabular-nums">
                    {amount(entry.neurons)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const DAY_MS = 86_400_000;

/** One bar per UTC day, because the limits reset at 00:00 UTC. */
function UsageTrend({
  trend,
  locale,
  messages,
}: {
  trend: NonNullable<PublicAiConfig["trend"]>;
  locale: Locale;
  messages: AppMessages;
}) {
  const t = messages.systemSettings.ai;
  const points = useMemo(() => {
    const used = new Map(
      trend.points.map((point) => [Date.parse(point.day), point.neurons]),
    );
    const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    return Array.from({ length: trend.days }, (_, index) => {
      const timestampMs = today - (trend.days - 1 - index) * DAY_MS;
      return { timestampMs, value: used.get(timestampMs) ?? 0 };
    });
  }, [trend]);
  const total = points.reduce((sum, { value }) => sum + value, 0);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{t.trendTitle}</h3>
        <p className="text-xs tabular-nums text-muted-foreground">
          {formatI18nTemplate(t.trendTotal, {
            days: numberFormat(locale, trend.days),
            used: numberFormat(locale, Math.round(total)),
          })}
        </p>
      </div>
      <div className="h-44">
        <MetricAreaChart
          points={points}
          color="var(--color-chart-1)"
          locale={locale}
          timeZone="UTC"
          interval="day"
          label={t.neurons}
          formatValue={(value) =>
            numberFormat(locale, Math.round(value * 10) / 10)
          }
          animationKey="ai-usage"
          mark="bar"
          showAxes
        />
      </div>
    </div>
  );
}

export function AiSettingsClient({
  locale,
  messages,
  userId,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.systemSettings.ai;
  const queryClient = useQueryClient();
  const queryKey = ["dashboard", "ai-config", userId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      requestAdminService<PublicAiConfig>("ai-config", { signal }),
    enabled: typeof window !== "undefined",
  });
  const config = query.data;
  // Only edited fields are kept, so the others follow the saved settings and
  // saving does not undo what another administrator changed.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const [saving, setSaving] = useState(false);
  const saved = config ? draftOf(config) : null;
  const draft = saved ? { ...saved, ...edits } : null;
  const edit = (change: Partial<Draft>) =>
    setEdits((current) => ({ ...current, ...change }));

  const dailyLimit = draft ? limitOf(draft.dailyLimit) : null;
  const userDailyLimit = draft ? limitOf(draft.userDailyLimit) : null;
  const differs = (key: keyof Draft) => draft?.[key] !== saved?.[key];
  const changed = (Object.keys(edits) as Array<keyof Draft>).some(differs);
  const valid = dailyLimit !== null && userDailyLimit !== null;

  async function save() {
    if (!draft || saving || !changed) return;
    if (dailyLimit === null || userDailyLimit === null) return;
    setSaving(true);
    try {
      const body: AiConfigUpdate = {
        ...(differs("enabled") ? { enabled: draft.enabled } : {}),
        ...(differs("dailyLimit") ? { dailyLimit } : {}),
        ...(differs("userDailyLimit") ? { userDailyLimit } : {}),
        ...(differs("model") ? { model: draft.model } : {}),
      };
      const next = await requestAdminService<PublicAiConfig>("ai-config", {
        method: "PATCH",
        body,
      });
      queryClient.setQueryData(queryKey, next);
      setEdits({});
      void queryClient.invalidateQueries({
        queryKey: ["dashboard", "ai-chart-status"],
      });
      toast.success(t.saved);
    } catch {
      toast.error(t.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  const state = config && draft ? "ready" : query.isError ? "error" : "loading";
  const selected = config?.models.find((model) => model.id === draft?.model);
  return (
    <Card id="ai-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RiSparkling2Line className="size-4" />
          {t.title}
        </CardTitle>
        <CardDescription>{t.description}</CardDescription>
      </CardHeader>
      <CardContent>
        <AutoResizer initial={false}>
          <AutoTransition initial={false} transitionKey={state} duration={0.2}>
            {config && draft ? (
              <div className="space-y-5">
                {config.bindingAvailable ? null : (
                  <p
                    role="status"
                    className="border border-dashed p-3 text-xs text-muted-foreground"
                  >
                    {t.bindingMissing}
                  </p>
                )}
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="ai-enabled">{t.enabled}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t.enabledHint}
                    </p>
                  </div>
                  <Switch
                    id="ai-enabled"
                    checked={draft.enabled}
                    disabled={saving}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                </div>
                <div className="grid gap-4 sm:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="ai-daily-limit">{t.dailyLimit}</Label>
                    <Input
                      id="ai-daily-limit"
                      type="number"
                      min={0}
                      step={1}
                      disabled={saving}
                      aria-invalid={dailyLimit === null}
                      value={draft.dailyLimit}
                      onChange={(event) =>
                        edit({ dailyLimit: event.target.value })
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ai-user-limit">{t.userDailyLimit}</Label>
                    <Input
                      id="ai-user-limit"
                      type="number"
                      min={0}
                      step={1}
                      disabled={saving}
                      aria-invalid={userDailyLimit === null}
                      value={draft.userDailyLimit}
                      onChange={(event) =>
                        edit({ userDailyLimit: event.target.value })
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ai-model">{t.model}</Label>
                    <Select
                      value={draft.model}
                      disabled={saving}
                      onValueChange={(model) => edit({ model })}
                    >
                      <SelectTrigger id="ai-model" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {config.models.map((model) => (
                          <SelectItem key={model.id} value={model.id}>
                            {model.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>{t.modelHint}</p>
                  <p>
                    {dailyLimit !== null && dailyLimit > DEFAULT_AI_DAILY_LIMIT
                      ? t.costHigh
                      : t.cost}
                  </p>
                </div>
                {selected?.available === false ? (
                  <p role="alert" className="text-xs text-danger-text">
                    {t.modelUnavailable}
                  </p>
                ) : null}
                <Button
                  type="button"
                  className="gap-2"
                  disabled={saving || !valid || !changed}
                  onClick={() => void save()}
                >
                  {saving ? <Spinner /> : <RiSave3Line />}
                  {saving
                    ? messages.systemSettings.saving
                    : messages.systemSettings.save}
                </Button>
                {config.bindingAvailable ? (
                  <div className="space-y-6 border-t pt-4">
                    <UsageToday
                      config={config}
                      locale={locale}
                      messages={messages}
                      userId={userId}
                    />
                    {config.trend ? (
                      <UsageTrend
                        trend={config.trend}
                        locale={locale}
                        messages={messages}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : state === "error" ? (
              <div
                role="alert"
                className="flex h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground"
              >
                {t.loadFailed}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void query.refetch()}
                >
                  {messages.notificationCenter.refresh}
                </Button>
              </div>
            ) : (
              <div className="flex h-28 items-center justify-center">
                <Spinner
                  className="size-6"
                  aria-label={messages.common.loading}
                />
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
      </CardContent>
    </Card>
  );
}

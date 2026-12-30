import { useState } from "react";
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
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { AiUsage } from "./ai-usage";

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
                  <AiUsage
                    usage={config.usage}
                    trend={config.trend}
                    limit={config.dailyLimit}
                    models={config.models}
                    copy={{
                      amount: t.neurons,
                      total: t.usageTotal,
                      trendTotal: t.trendTotal,
                    }}
                    locale={locale}
                    messages={messages}
                    userId={userId}
                  />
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

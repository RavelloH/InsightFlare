import { useCallback, useMemo } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import {
  RiDatabase2Line,
  RiFlashlightLine,
  RiQuestionAnswerLine,
  RiTimerFlashLine,
  RiUser3Line,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { Reveal } from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import {
  AI_BACKGROUND_USER_ID,
  type AiUnit,
  type AiUsageReport,
} from "@/lib/ai/config";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { AccountUserData } from "@/lib/dashboard-api/contract/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  AiUsageBreakdownCard,
  type UsageDimension,
} from "./ai-usage-breakdown";
import { AiUsageTrendCard } from "./ai-usage-trend";

const NEAR_LIMIT = 0.8;

export function AiUsagePanel({
  unit,
  days,
  limit,
  models,
  locale,
  messages,
  userId,
}: {
  unit: AiUnit;
  days: number;
  /** Null while there is no limit to compare with. */
  limit: number | null;
  models: readonly { id: string; label: string }[];
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.aiUsage;
  const query = useQuery({
    queryKey: ["dashboard", "ai-usage", userId, unit, days],
    queryFn: ({ signal }) =>
      requestAdminService<AiUsageReport | null>("ai-usage", {
        params: { unit, days },
        signal,
      }),
    enabled: typeof window !== "undefined",
    // Only between ranges: the other service counts something else.
    placeholderData: (previous, last) =>
      last?.queryKey[3] === unit ? previous : undefined,
  });
  const report = query.data;
  const entries = report?.entries;
  const users = useQuery({
    queryKey: ["dashboard", "ai-usage-users", userId],
    queryFn: ({ signal }) =>
      requestAdminService<AccountUserData[]>("users", { signal }),
    enabled: Boolean(entries?.length),
  });
  const nameOf = useCallback(
    (dimension: UsageDimension, id: string) => {
      if (dimension === "feature")
        return (t.features as Record<string, string>)[id] ?? id;
      if (dimension === "model")
        return models.find((model) => model.id === id)?.label ?? id;
      if (id === AI_BACKGROUND_USER_ID) return t.background;
      const user = users.data?.find((item) => item.id === id);
      return user ? user.name || user.username || user.email : id;
    },
    [models, t, users.data],
  );
  const sums = useMemo(() => {
    const total = { amount: 0, requests: 0, inputTokens: 0, cachedTokens: 0 };
    for (const entry of entries ?? [])
      for (const key of Object.keys(total) as (keyof typeof total)[])
        total[key] += entry[key];
    return total;
  }, [entries]);

  const failed = query.isError && !report;
  const failure = failed ? (
    <Card>
      <CardContent
        role="alert"
        className="flex h-40 flex-col items-center justify-center gap-3 text-sm text-muted-foreground"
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
      </CardContent>
    </Card>
  ) : null;

  const count = (value: number) => numberFormat(locale, Math.round(value));
  const percent = (value: number) => percentFormat(locale, value);
  const today = (report?.used ?? 0) + (report?.reserved ?? 0);
  const share = limit ? today / limit : null;
  const unitName = t.units[unit];
  const activeUsers = new Set(entries?.map((entry) => entry.userId));
  activeUsers.delete(AI_BACKGROUND_USER_ID);
  const breakdown = {
    entries,
    // Changes with everything that the rows are made of.
    version: `${unit}:${days}:${query.dataUpdatedAt}:${users.dataUpdatedAt}:${models.length}`,
    nameOf,
    locale,
    messages,
  };

  const exhausted = report?.providerExhausted === true;
  const trend = days > 1;
  const content = (
    <div className="space-y-4">
      <Reveal id={String(exhausted)} empty={!exhausted} pull="mb-0">
        {exhausted ? (
          <p
            role="status"
            className="border border-dashed p-3 text-xs text-warning-text"
          >
            {t.providerExhausted}
          </p>
        ) : null}
      </Reveal>
      <MetricSummaryGrid
        columns={4}
        loading={!report}
        ariaLabel={t.title}
        items={[
          {
            id: "today",
            label: t.today,
            icon: <RiTimerFlashLine />,
            value: count(today),
            detail:
              limit === null || share === null
                ? unitName
                : formatI18nTemplate(t.ofLimit, {
                    share: percent(share),
                    limit: count(limit),
                    unit: unitName,
                  }),
            tone: share !== null && share >= NEAR_LIMIT ? "warning" : "default",
          },
          {
            id: "total",
            label: t.total,
            icon: <RiFlashlightLine />,
            value: count(sums.amount),
            detail: formatI18nTemplate(t.perDay, {
              amount: count(sums.amount / (report?.days ?? 1)),
              unit: unitName,
            }),
          },
          {
            id: "requests",
            label: t.requests,
            icon: <RiQuestionAnswerLine />,
            value: count(sums.requests),
            detail: formatI18nTemplate(t.perRequest, {
              amount: sums.requests ? count(sums.amount / sums.requests) : "—",
              unit: unitName,
            }),
          },
          unit === "tokens"
            ? {
                id: "cached",
                label: t.cached,
                icon: <RiDatabase2Line />,
                value: sums.inputTokens
                  ? percent(sums.cachedTokens / sums.inputTokens)
                  : "—",
                detail: formatI18nTemplate(t.ofInput, {
                  input: count(sums.inputTokens),
                }),
              }
            : {
                id: "users",
                label: t.activeUsers,
                icon: <RiUser3Line />,
                value: count(activeUsers.size),
                detail: t.withoutTasks,
              },
        ]}
      />
      <Reveal id={String(trend)} empty={!trend} pull="-mt-4" className="py-px">
        {trend ? (
          <AiUsageTrendCard
            report={report ?? undefined}
            loading={query.isPending}
            unitName={unitName}
            nameOf={nameOf}
            locale={locale}
            messages={messages}
          />
        ) : null}
      </Reveal>
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0">
          <AiUsageBreakdownCard {...breakdown} dimensions={["userId"]} />
        </div>
        <div className="min-w-0">
          <AiUsageBreakdownCard
            {...breakdown}
            dimensions={["feature", "model"]}
          />
        </div>
      </div>
    </div>
  );
  return (
    <AutoTransition
      initial={false}
      transitionKey={failed ? "failed" : report === null ? "none" : "report"}
      duration={0.16}
    >
      {failed ? failure : report === null ? null : content}
    </AutoTransition>
  );
}

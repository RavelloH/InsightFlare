import { useMemo } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { Skeleton } from "@insightflare/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import {
  RiBarChart2Line,
  RiCpuLine,
  RiDatabase2Line,
  RiFlashlightLine,
  RiFunctionLine,
  RiQuestionAnswerLine,
  RiTimerFlashLine,
  RiUser3Line,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import {
  AI_BACKGROUND_USER_ID,
  type AiUnit,
  type AiUsageEntry,
  type AiUsageReport,
} from "@/lib/ai/config";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { AccountUserData } from "@/lib/dashboard-api/contract/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

const DAY_MS = 86_400_000;
const NEAR_LIMIT = 0.8;

interface Group {
  key: string;
  requests: number;
  amount: number;
}

/** Largest first. */
export function groupUsage(
  entries: readonly AiUsageEntry[],
  by: "userId" | "feature" | "model",
): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const group = groups.get(entry[by]) ?? {
      key: entry[by],
      requests: 0,
      amount: 0,
    };
    group.requests += entry.requests;
    group.amount += entry.amount;
    groups.set(group.key, group);
  }
  return [...groups.values()].sort((a, b) => b.amount - a.amount);
}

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
    // Only between ranges: the other account counts something else.
    placeholderData: (previous, last) =>
      last?.queryKey[3] === unit ? previous : undefined,
  });
  const users = useQuery({
    queryKey: ["dashboard", "ai-usage-users", userId],
    queryFn: ({ signal }) =>
      requestAdminService<AccountUserData[]>("users", { signal }),
    enabled: Boolean(query.data?.entries.length),
  });
  const report = query.data;
  const points = useMemo(() => {
    if (!report) return [];
    const used = new Map(report.points.map(({ day, amount }) => [day, amount]));
    const last = Date.parse(report.lastDay);
    return Array.from({ length: report.days }, (_, index) => {
      const timestampMs = last - (report.days - 1 - index) * DAY_MS;
      const day = new Date(timestampMs).toISOString().slice(0, 10);
      return { timestampMs, value: used.get(day) ?? 0 };
    });
  }, [report]);

  if (query.isError && !report)
    return (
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
    );
  if (report === null) return null;

  const entries = report?.entries ?? [];
  const sum = (key: "amount" | "requests" | "inputTokens" | "cachedTokens") =>
    entries.reduce((total, entry) => total + entry[key], 0);
  const count = (value: number) => numberFormat(locale, Math.round(value));
  const percent = (value: number) => percentFormat(locale, value);
  const total = sum("amount");
  const requests = sum("requests");
  const input = sum("inputTokens");
  const today = (report?.used ?? 0) + (report?.reserved ?? 0);
  const share = limit ? today / limit : null;
  const unitName = t.units[unit];
  const userName = (id: string) => {
    if (id === AI_BACKGROUND_USER_ID) return t.background;
    const user = users.data?.find((item) => item.id === id);
    return user ? user.name || user.username || user.email : id;
  };
  const features: Record<string, string> = t.features;
  const breakdowns = [
    { by: "userId", title: t.users, icon: RiUser3Line, name: userName },
    {
      by: "feature",
      title: t.featuresTitle,
      icon: RiFunctionLine,
      name: (key: string) => features[key] ?? key,
    },
    {
      by: "model",
      title: t.models,
      icon: RiCpuLine,
      name: (key: string) => models.find(({ id }) => id === key)?.label ?? key,
    },
  ] as const;

  return (
    <div className="space-y-4">
      {report?.providerExhausted ? (
        <p
          role="status"
          className="border border-dashed p-3 text-xs text-warning-text"
        >
          {t.providerExhausted}
        </p>
      ) : null}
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
            value: count(total),
            detail: formatI18nTemplate(t.perDay, {
              amount: count(total / (report?.days ?? 1)),
              unit: unitName,
            }),
          },
          {
            id: "requests",
            label: t.requests,
            icon: <RiQuestionAnswerLine />,
            value: count(requests),
            detail: formatI18nTemplate(t.perRequest, {
              amount: requests ? count(total / requests) : "—",
              unit: unitName,
            }),
          },
          unit === "tokens"
            ? {
                id: "cached",
                label: t.cached,
                icon: <RiDatabase2Line />,
                value: input ? percent(sum("cachedTokens") / input) : "—",
                detail: formatI18nTemplate(t.ofInput, { input: count(input) }),
              }
            : {
                id: "users",
                label: t.activeUsers,
                icon: <RiUser3Line />,
                value: count(
                  groupUsage(entries, "userId").filter(
                    ({ key }) => key !== AI_BACKGROUND_USER_ID,
                  ).length,
                ),
                detail: t.withoutTasks,
              },
        ]}
      />
      {days > 1 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <RiBarChart2Line className="size-4" />
              {t.trend}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="h-52">
              {report ? (
                <MetricAreaChart
                  points={points}
                  color="var(--color-chart-1)"
                  locale={locale}
                  // The limits start again at 00:00 UTC, so days are UTC days.
                  timeZone="UTC"
                  interval="day"
                  label={unitName}
                  formatValue={count}
                  animationKey={`ai-usage-${unit}`}
                  mark="bar"
                  showAxes
                />
              ) : (
                <Skeleton className="size-full" />
              )}
            </div>
          </CardContent>
        </Card>
      ) : null}
      <div className="grid gap-4 xl:grid-cols-3">
        {breakdowns.map(({ by, title, icon: Icon, name }) => (
          <Card key={by} className="min-w-0">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Icon className="size-4" />
                {title}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!report ? (
                <Skeleton className="h-24 w-full" />
              ) : entries.length === 0 ? (
                <p className="border border-dashed p-6 text-center text-xs text-muted-foreground">
                  {t.empty}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t.name}</TableHead>
                      <TableHead className="text-right">{t.requests}</TableHead>
                      <TableHead className="text-right">{t.usage}</TableHead>
                      <TableHead className="text-right">{t.share}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {groupUsage(entries, by).map((group) => (
                      <TableRow key={group.key}>
                        <TableCell className="max-w-40 truncate font-medium">
                          <bdi title={name(group.key)}>{name(group.key)}</bdi>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {count(group.requests)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {count(group.amount)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          {total ? percent(group.amount / total) : "—"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}

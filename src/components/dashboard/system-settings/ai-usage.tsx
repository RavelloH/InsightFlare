import { useMemo } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { useQuery } from "@tanstack/react-query";

import {
  AI_BACKGROUND_USER_ID,
  type AiUsageDay,
  type PublicAiConfig,
} from "@/lib/ai/config";
import { numberFormat, percentFormat } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { AccountUserData } from "@/lib/dashboard-api/contract/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

/** Texts that name the unit in which the provider counts. */
interface UsageCopy {
  amount: string;
  total: string;
  trendTotal: string;
}

interface UsageProps {
  usage: AiUsageDay | null;
  limit: number;
  models?: readonly { id: string; label: string }[];
  /** Adds how much of the input came from the cache of the provider. */
  showCached?: boolean;
  copy: UsageCopy;
  locale: Locale;
  messages: AppMessages;
  userId: string;
}

function UsageToday({
  usage,
  limit,
  models = [],
  showCached = false,
  copy,
  locale,
  messages,
  userId,
}: UsageProps) {
  const t = messages.systemSettings.ai;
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
    if (id === AI_BACKGROUND_USER_ID) return t.background;
    const user = users.data?.find((item) => item.id === id);
    return user ? user.name || user.username || user.email : id;
  };
  const features: Record<string, string> = t.features;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{t.usageTitle}</h3>
        <p className="text-xs tabular-nums text-muted-foreground">
          {formatI18nTemplate(copy.total, {
            used: amount(usage.used + usage.reserved),
            limit: amount(limit),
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
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.user}</TableHead>
              <TableHead>{t.feature}</TableHead>
              <TableHead>{t.model}</TableHead>
              <TableHead className="text-right">{t.requests}</TableHead>
              {showCached ? (
                <TableHead className="text-right">{t.cached}</TableHead>
              ) : null}
              <TableHead className="text-right">{copy.amount}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {usage.entries.map((entry) => (
              <TableRow key={`${entry.userId}:${entry.feature}:${entry.model}`}>
                <TableCell className="font-medium">
                  <bdi>{userName(entry.userId)}</bdi>
                </TableCell>
                <TableCell>
                  {features[entry.feature] ?? entry.feature}
                </TableCell>
                <TableCell>
                  {models.find((model) => model.id === entry.model)?.label ??
                    entry.model}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {numberFormat(locale, entry.requests)}
                </TableCell>
                {showCached ? (
                  <TableCell className="text-right tabular-nums">
                    {entry.inputTokens > 0
                      ? percentFormat(
                          locale,
                          entry.cachedTokens / entry.inputTokens,
                        )
                      : "—"}
                  </TableCell>
                ) : null}
                <TableCell className="text-right tabular-nums">
                  {amount(entry.amount)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

const DAY_MS = 86_400_000;

/** One bar per UTC day, because the limits reset at 00:00 UTC. */
function UsageTrend({
  trend,
  copy,
  locale,
  messages,
}: {
  trend: NonNullable<PublicAiConfig["trend"]>;
  copy: UsageCopy;
  locale: Locale;
  messages: AppMessages;
}) {
  const t = messages.systemSettings.ai;
  const points = useMemo(() => {
    const used = new Map(
      trend.points.map((point) => [Date.parse(point.day), point.amount]),
    );
    const today = Date.parse(trend.today);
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
          {formatI18nTemplate(copy.trendTotal, {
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
          label={copy.amount}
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

/** What AI requests used today and in the days before. */
export function AiUsage({
  trend,
  ...props
}: UsageProps & { trend: PublicAiConfig["trend"] }) {
  return (
    <div className="space-y-6 border-t pt-4">
      <UsageToday {...props} />
      {trend ? (
        <UsageTrend
          trend={trend}
          copy={props.copy}
          locale={props.locale}
          messages={props.messages}
        />
      ) : null}
    </div>
  );
}

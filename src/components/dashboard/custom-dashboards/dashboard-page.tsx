import { AutoTransition } from "@insightflare/ui/auto-transition";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { useQuery } from "@tanstack/react-query";

import {
  dashboardDetailQueryOptions,
  DashboardRequestError,
} from "@/lib/custom-dashboards/client/api";
import type { DashboardDetail } from "@/lib/custom-dashboards/contract/resource";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { CardShell } from "./card-shell";
import { DashboardGrid } from "./dashboard-grid";
import { MetricCard } from "./metric-card";

function DashboardBody({
  dashboard,
  locale,
  messages,
}: {
  readonly dashboard: DashboardDetail;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards;
  const cards = new Map(dashboard.config.cards.map((card) => [card.id, card]));
  const showComparison = dashboard.config.defaults.comparison.mode !== "off";
  const meta = [
    dashboard.visibility === "team" ? copy.shared : null,
    dashboard.isOwner
      ? null
      : formatI18nTemplate(copy.owner, { name: dashboard.ownerName }),
  ].filter(Boolean);
  return (
    <div className="space-y-4">
      <PageHeading
        title={dashboard.name}
        subtitle={[dashboard.description, ...meta].filter(Boolean).join(" · ")}
      />
      {dashboard.config.cards.length === 0 ? (
        <p className="border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          {copy.empty}
        </p>
      ) : (
        <DashboardGrid
          layout={dashboard.config.layout}
          renderCard={(placement) => {
            const card = cards.get(placement.cardId);
            if (!card) return null;
            if (card.visualization.type === "metric")
              return (
                <MetricCard
                  card={card}
                  size={placement.size}
                  locale={locale}
                  messages={messages}
                  showComparison={showComparison}
                />
              );
            return (
              <CardShell
                title={card.title || card.visualization.type}
                status="unsupported"
                messages={messages}
              >
                {null}
              </CardShell>
            );
          }}
        />
      )}
    </div>
  );
}

export function CustomDashboardPage({
  dashboardId,
  userId,
  locale,
  messages,
}: {
  readonly dashboardId: string;
  readonly userId: string;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards;
  const query = useQuery(dashboardDetailQueryOptions(userId, dashboardId));
  const state = query.data
    ? "ready"
    : query.isError
      ? query.error instanceof DashboardRequestError &&
        query.error.status === 404
        ? "missing"
        : "error"
      : "loading";
  return (
    <AutoTransition transitionKey={state} type="fade" duration={0.18}>
      {state === "ready" && query.data ? (
        <DashboardBody
          dashboard={query.data.dashboard}
          locale={locale}
          messages={messages}
        />
      ) : state === "loading" ? (
        <div className="flex min-h-64 items-center justify-center">
          <Spinner className="size-6" />
        </div>
      ) : (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {state === "missing" ? copy.notFound : copy.loadFailed}
        </p>
      )}
    </AutoTransition>
  );
}

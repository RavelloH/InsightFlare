import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  RiArrowRightUpLine,
  RiBarChartLine,
  RiBookOpenLine,
  RiDashboardLine,
  RiFilterLine,
  RiGithubLine,
  RiGlobalLine,
  RiPulseLine,
} from "@remixicon/react";

import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import type { DashboardRootContext } from "@/lib/dashboard/server";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { WorkspaceProjectCreate } from "./workspace-project-create";

function PreviewGraphic({ kind }: { kind: number }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 160 46"
      className="h-12 w-full text-foreground"
    >
      {kind === 2 ? (
        [155, 115, 77, 38].map((width, i) => (
          <rect
            key={i}
            x="2"
            y={2 + i * 11}
            width={width}
            height="7"
            fill="currentColor"
            opacity={0.36 - i * 0.06}
          />
        ))
      ) : kind === 3 ? (
        <>
          {[2, 55, 108].map((x) => (
            <rect
              key={x}
              x={x}
              y="2"
              width="50"
              height="16"
              fill="currentColor"
              opacity=".10"
            />
          ))}
          <rect
            x="2"
            y="22"
            width="103"
            height="22"
            fill="currentColor"
            opacity=".10"
          />
          <rect
            x="109"
            y="22"
            width="49"
            height="22"
            fill="currentColor"
            opacity=".17"
          />
        </>
      ) : kind === 1 ? (
        [9, 12, 8, 23, 19, 27, 15, 31, 22, 38, 32, 43].map((height, i) => (
          <rect
            key={i}
            x={i * 13 + 2}
            y={45 - height}
            width="8"
            height={height}
            fill="currentColor"
            opacity=".30"
          />
        ))
      ) : (
        <>
          {[10, 25, 40].map((y) => (
            <path
              key={y}
              d={`M0 ${y}H160`}
              stroke="currentColor"
              opacity=".10"
            />
          ))}
          <path
            d="M0 40L14 34L28 36L42 24L56 29L70 17L84 20L98 10L112 16L126 8L140 12L160 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            opacity=".50"
          />
        </>
      )}
    </svg>
  );
}

export function WorkspaceOnboarding({
  locale,
  messages,
  dashboard,
  preview,
}: {
  locale: Locale;
  messages: AppMessages;
  dashboard: DashboardRootContext;
  preview: boolean;
}) {
  const copy = messages.onboarding;
  const siteCreateCopy = messages.adminSites;
  const canCreateProject = dashboard.teams.some((team) =>
    canManageTeam(team.membershipRole, dashboard.user.systemRole),
  );
  const features = [
    {
      title: copy.traffic,
      description: copy.trafficDescription,
      Icon: RiBarChartLine,
      path: buildSitePath(locale, "xeoos-team", "acme-corp-com"),
    },
    {
      title: copy.realtime,
      description: copy.realtimeDescription,
      Icon: RiPulseLine,
      path: buildSitePath(locale, "xeoos-team", "acme-corp-com", "realtime"),
    },
    {
      title: copy.conversion,
      description: copy.conversionDescription,
      Icon: RiFilterLine,
      path: buildSitePath(locale, "xeoos-team", "acme-corp-com", "funnels"),
    },
    {
      title: copy.dashboards,
      description: copy.dashboardsDescription,
      Icon: RiDashboardLine,
      path: `/${locale}/app/dashboards/new`,
    },
  ];
  return (
    <div className="space-y-4">
      <PageHeading title={messages.workspace.title} subtitle={copy.welcome} />
      {preview && (
        <p className="text-xs text-muted-foreground" role="status">
          {copy.preview}
        </p>
      )}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4">
          <Card>
            <CardContent className="grid items-center gap-6 p-6 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)]">
              <div className="space-y-3">
                <RiGlobalLine className="size-6" aria-hidden />
                <div className="space-y-1">
                  <h2 className="text-lg font-medium">{copy.firstSite}</h2>
                  <p className="text-sm text-muted-foreground">
                    {copy.firstSiteDescription}
                  </p>
                </div>
                {canCreateProject ? (
                  <WorkspaceProjectCreate
                    dashboard={dashboard}
                    locale={locale}
                    messages={messages}
                    preview={preview}
                  />
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {copy.noPermission}
                  </p>
                )}
              </div>
              <div className="hidden border border-foreground/10 p-3 sm:block">
                <PreviewGraphic kind={3} />
                <PreviewGraphic kind={0} />
              </div>
            </CardContent>
          </Card>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium">{copy.explore}</h2>
            <a
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              href="https://demo.insightflare.net/"
              target="_blank"
              rel="noreferrer"
            >
              {copy.demo}
              <RiArrowRightUpLine className="size-3" />
            </a>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {features.map(({ title, description, Icon, path }, i) => (
              <a
                key={title}
                href={`https://demo.insightflare.net${path}`}
                target="_blank"
                rel="noreferrer"
                className="group block min-w-0 focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={`${title} · ${copy.demo}`}
              >
                <Card className="h-full transition-colors group-hover:border-foreground/25">
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0" aria-hidden />
                      <span className="flex-1">{title}</span>
                      <RiArrowRightUpLine
                        className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
                        aria-hidden
                      />
                    </CardTitle>
                    <CardDescription>{description}</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <PreviewGraphic kind={i} />
                  </CardContent>
                </Card>
              </a>
            ))}
          </div>
        </div>
        <aside className="grid gap-4 md:grid-cols-2 xl:grid-cols-1">
          <Card>
            <CardHeader>
              <CardTitle>{copy.quickStart}</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="grid list-decimal gap-3 pl-4 text-muted-foreground">
                <li>{siteCreateCopy.create}</li>
                <li>{copy.install}</li>
                <li>{copy.analyze}</li>
              </ol>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{copy.resources}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              {[
                {
                  label: copy.docs,
                  href: "https://insightflare.net/docs",
                  Icon: RiBookOpenLine,
                },
                {
                  label: copy.demo,
                  href: "https://demo.insightflare.net/",
                  Icon: RiDashboardLine,
                },
                {
                  label: "GitHub",
                  href: "https://github.com/RavelloH/InsightFlare",
                  Icon: RiGithubLine,
                },
              ].map(({ label, href, Icon }) => (
                <a
                  key={href}
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-2 text-muted-foreground hover:text-foreground"
                >
                  <Icon className="size-4" />
                  <span className="flex-1">{label}</span>
                  <RiArrowRightUpLine className="size-3" />
                </a>
              ))}
            </CardContent>
          </Card>
        </aside>
      </div>
    </div>
  );
}

import type { ReactNode } from "react";

import { AnalyticsTabs } from "@/components/dashboard/common/analytics-tabs";
import { groupSiteSections } from "@/components/dashboard/common/site-navigation";
import { ShareHeader } from "@/components/dashboard/sharing/share-header";
import { DashboardQueryProvider } from "@/components/dashboard/shell/dashboard-query-provider";
import { HeaderReveal } from "@/components/header-reveal";
import { PageTransition } from "@/components/page-transition";
import { publicDashboardSiteId } from "@/lib/dashboard/client/request";
import { parseFilterDocumentFromSearchParams } from "@/lib/dashboard/query-state";
import { sharePath } from "@/lib/dashboard/share-path";
import { parseFilterScopePreference } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { usePathname, useSearchParams } from "@/lib/router";

interface ShareDashboardShellProps {
  locale: Locale;
  messages: AppMessages;
  slug: string;
  siteName: string;
  children: ReactNode;
}

const SHARE_TABS = [
  "overview",
  "pages",
  "referrers",
  "campaigns",
  "retention",
  "geo",
  "devices",
  "browsers",
  "performance",
] as const;

function shareTabHref(locale: Locale, slug: string, key: string): string {
  return sharePath(locale, slug, key === "overview" ? undefined : key);
}

export function ShareDashboardShell({
  locale,
  messages,
  slug,
  siteName,
  children,
}: ShareDashboardShellProps) {
  const publicSiteId = publicDashboardSiteId(slug);
  const pathname = usePathname() || "";
  const routeSearchParams = useSearchParams();
  const initialFilters = parseFilterDocumentFromSearchParams(routeSearchParams);
  const initialScopePreference = parseFilterScopePreference(routeSearchParams);
  const { tabs, pages, group } = groupSiteSections(
    SHARE_TABS.map((key) => ({ key, href: shareTabHref(locale, slug, key) })),
    pathname.split("/").filter(Boolean)[3] ?? "overview",
  );
  const isGeoRoute = pathname.endsWith("/geo");
  const rootClassName = isGeoRoute
    ? "flex h-svh min-h-0 flex-col bg-background text-foreground"
    : "min-h-svh bg-background text-foreground";
  const contentClassName = isGeoRoute
    ? "flex min-h-0 w-full min-w-0 flex-1 flex-col md:overflow-hidden [&>[data-page-transition]]:flex [&>[data-page-transition]]:h-full [&>[data-page-transition]]:min-h-0 [&>[data-page-transition]]:flex-1 [&>[data-page-transition]]:flex-col"
    : "mx-auto w-full max-w-[1400px] p-4 md:p-6";

  return (
    <DashboardQueryProvider
      scopeKey={publicSiteId}
      maxRangeDays={365}
      initialFilters={initialFilters}
      initialScopePreference={initialScopePreference}
    >
      <div className={rootClassName}>
        <div className="sticky top-0 z-20 shrink-0">
          <div className="relative z-10 border-b bg-background/92 backdrop-blur">
            <div className="p-3">
              <ShareHeader
                locale={locale}
                messages={messages}
                publicSiteId={publicSiteId}
                siteName={siteName}
              />
            </div>
            <div className="px-3">
              <AnalyticsTabs
                label={messages.navigation.primary}
                items={tabs.map((tab) => ({
                  ...tab,
                  label: messages.navigation[tab.key],
                }))}
              />
            </div>
          </div>
          <HeaderReveal
            open={pages.length > 0}
            className="shrink-0 border-b bg-background/92 px-3 backdrop-blur"
          >
            <AnalyticsTabs
              label={group && messages.navigation[group]}
              items={pages.map((page) => ({
                ...page,
                label: messages.navigation[page.key],
              }))}
            />
          </HeaderReveal>
        </div>
        <main
          id="main-content"
          tabIndex={-1}
          className={`${contentClassName} outline-none`}
        >
          <PageTransition>{children}</PageTransition>
        </main>
      </div>
    </DashboardQueryProvider>
  );
}

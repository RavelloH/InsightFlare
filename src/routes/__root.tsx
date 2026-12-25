import { lazy, Suspense, useEffect } from "react";
import jetBrainsMonoLatinUrl from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url";
import { FlagAssetProvider } from "@insightflare/product-ui/flag-icon";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { SCROLLBAR_POLICY_INIT_SCRIPT } from "@insightflare/ui/overlay-scrollbar";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { UiLabelsProvider } from "@insightflare/ui/ui-labels";
import { RiFileWarningLine, RiGithubLine, RiHome4Line } from "@remixicon/react";
import {
  createRootRoute,
  HeadContent,
  Outlet,
  ScriptOnce,
  Scripts,
  useLocation,
} from "@tanstack/react-router";

import globalStylesheetUrl from "@/app/globals.css?url";
import { AppToaster } from "@/components/app-toaster";
import { GlobalScrollbars } from "@/components/global-scrollbars";
import { AppQueryProvider } from "@/components/query-client-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { AccountPreferencesProvider } from "@/components/time-zone-provider";
import { APP_NAME } from "@/lib/constants";
import { setExternalServices } from "@/lib/external-services";
import { loadExternalServices } from "@/lib/external-services.functions";
import { createFlagAssetResolver, type FlagAssets } from "@/lib/flag-assets";
import {
  type Locale,
  localeToHtmlLang,
  resolveLocale,
} from "@/lib/i18n/config";
import errorPages from "@/lib/i18n/generated/error-pages";
import type { AppMessages } from "@/lib/i18n/messages";
import { preloadPathMessages } from "@/lib/i18n/runtime-messages";
import { resolveUiLabels } from "@/lib/i18n/ui-labels";
import Link from "@/lib/router";
import {
  handleSkipToMainContent,
  isTokenFragmentAuthRoute,
  MAIN_CONTENT_ID,
  SKIP_LINK_INIT_SCRIPT,
} from "@/lib/skip-link";
// Stress fixtures are exclusively for development / E2E. They must never
// pull event detail drawers into the production root chunk.
const DevLayerFixture = import.meta.env.DEV
  ? lazy(() =>
      import("@/components/dashboard/site-pages/overview/layer-system-fixture").then(
        (module) => ({ default: module.LayerSystemFixture }),
      ),
    )
  : null;

function DevelopmentFixtures() {
  const search = useLocation({ select: (location) => location.searchStr });
  if (!DevLayerFixture || !new URLSearchParams(search).has("__layerFixture"))
    return null;
  return (
    <Suspense fallback={null}>
      <DevLayerFixture />
    </Suspense>
  );
}
const flagAssetResolver = createFlagAssetResolver(
  JSON.parse(
    import.meta.env.VITE_FLAG_ASSETS || '{"base":"","names":[]}',
  ) as FlagAssets,
);
const SKIP_TO_MAIN_CONTENT_LABELS: Record<Locale, string> = {
  en: "Skip to main content",
  zh: "跳转到主要内容",
  "zh-tw": "跳轉到主要內容",
  ja: "メインコンテンツへスキップ",
};
const THEME_INIT_SCRIPT = `(function(){try{var k='insightflare-theme';var q=new URLSearchParams(location.search).get('theme');var t=q==='light'||q==='dark'?q:localStorage.getItem(k)||'system';var d=t==='dark'||(t==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);document.documentElement.style.colorScheme=d?'dark':'light'}catch(e){}})()`;
const ESBUILD_NAME_HELPER_SCRIPT = `(function(){if(typeof globalThis.__name!=="function"){globalThis.__name=function(target){return target}}})()`;
const DEMO_ANALYTICS_SCRIPT_SRC =
  "https://insight.ravelloh.com/script.js?siteId=04de9d96-fcec-41b1-b259-56e0dbaa2c5e";
// Context callbacks are synchronous, so preload before entering locale routes.
async function preloadRouteLanguage({
  location,
}: {
  location: { pathname: string };
}): Promise<void> {
  await preloadPathMessages(location.pathname);
}
export const Route = createRootRoute({
  beforeLoad: preloadRouteLanguage,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "description", content: `${APP_NAME} analytics dashboard` },
    ],
    links: [
      { rel: "icon", href: "/favicon.ico" },
      { rel: "manifest", href: "/site.webmanifest" },
      {
        rel: "preload",
        href: jetBrainsMonoLatinUrl,
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      { rel: "stylesheet", href: globalStylesheetUrl },
    ],
  }),
  // External service base URLs (env-overridable). Resolved once during SSR and
  // dehydrated with the page; never refetched on client-side navigation.
  loader: () => loadExternalServices(),
  staleTime: Infinity,
  shouldReload: false,
  notFoundComponent: NotFoundPage,
  errorComponent: ErrorPage,
  component: RootDocument,
});
function RootDocument() {
  // Store before children render so their request builders see the overrides.
  setExternalServices(Route.useLoaderData());
  const pathname = useLocation({ select: (location) => location.pathname });
  const locale = resolveLocale(pathname.split("/")[1]);
  const uiLabels = resolveUiLabels(locale);
  const showSkipLink = !isTokenFragmentAuthRoute(pathname);

  return (
    <html lang={localeToHtmlLang(locale)} suppressHydrationWarning>
      <head>
        <ScriptOnce>{SCROLLBAR_POLICY_INIT_SCRIPT}</ScriptOnce>
        <HeadContent />
        <ScriptOnce>{THEME_INIT_SCRIPT}</ScriptOnce>
        <ScriptOnce>{SKIP_LINK_INIT_SCRIPT}</ScriptOnce>
      </head>
      <body className="antialiased font-mono">
        {showSkipLink ? (
          <a
            href={`#${MAIN_CONTENT_ID}`}
            data-skip-to-main="true"
            onClick={handleSkipToMainContent}
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-40 focus:border focus:border-border focus:bg-background focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-foreground focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring"
          >
            {SKIP_TO_MAIN_CONTENT_LABELS[locale]}
          </a>
        ) : null}
        <GlobalScrollbars>
          <ScriptOnce>{ESBUILD_NAME_HELPER_SCRIPT}</ScriptOnce>
          <FlagAssetProvider resolve={flagAssetResolver}>
            <UiLabelsProvider labels={uiLabels}>
              <LayerManagerProvider>
                {import.meta.env.DEV && <DevelopmentFixtures />}
                <AppQueryProvider>
                  <AccountPreferencesProvider>
                    <ThemeProvider>
                      <TooltipProvider>
                        <Outlet />
                      </TooltipProvider>
                      <AppToaster />
                    </ThemeProvider>
                  </AccountPreferencesProvider>
                </AppQueryProvider>
              </LayerManagerProvider>
            </UiLabelsProvider>
          </FlagAssetProvider>
        </GlobalScrollbars>
        {import.meta.env.VITE_DEMO_MODE === "1" &&
        !/\/(authorize|login|reset-password)(?:\/|$)/.test(pathname) ? (
          <script defer src={DEMO_ANALYTICS_SCRIPT_SRC} />
        ) : null}
        <Scripts />
      </body>
    </html>
  );
}
export function NotFoundPage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const locale = resolveLocale(pathname.split("/")[1]);
  const copy = errorPages[locale];
  const reportUrl = buildErrorReportUrl({
    pathname,
    status: 404,
    reason: copy.notFoundReason,
  });

  return (
    <ErrorPageLayout
      locale={locale}
      pathname={pathname || "/"}
      copy={copy}
      status={404}
      eyebrow={copy.notFoundEyebrow}
      title={copy.notFoundTitle}
      description={copy.notFoundDescription}
      reason={copy.notFoundReason}
      reportUrl={reportUrl}
      details={null}
    />
  );
}
export function ErrorPage({ error }: { error: unknown }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const locale = resolveLocale(pathname.split("/")[1]);
  const copy = errorPages[locale];
  const errorName =
    error instanceof Error && error.name.trim()
      ? error.name
      : copy.defaultErrorName;
  const errorMessage =
    error instanceof Error && error.message.trim()
      ? error.message
      : copy.defaultErrorMessage;
  const reportUrl = buildErrorReportUrl({
    pathname,
    status: 500,
    reason: copy.unexpectedReason,
    errorName,
    errorMessage,
  });

  return (
    <ErrorPageLayout
      locale={locale}
      pathname={pathname || "/"}
      copy={copy}
      status={500}
      eyebrow={copy.errorEyebrow}
      title={copy.errorTitle}
      description={copy.errorDescription}
      reason={copy.unexpectedReason}
      reportUrl={reportUrl}
      details={{ errorName, errorMessage }}
    />
  );
}
function buildErrorReportUrl({
  pathname,
  status,
  reason,
  errorName,
  errorMessage,
}: {
  pathname: string;
  status: number;
  reason: string;
  errorName?: string;
  errorMessage?: string;
}) {
  const title = `[Bug] ${APP_NAME} ${status} on ${pathname || "/"}`;
  const body = [
    "### What happened",
    "",
    "Please describe what you expected and what happened.",
    "",
    "### Diagnostic context",
    `- Status: ${status}`,
    `- Reason: ${reason}`,
    `- Path: ${pathname || "/"}`,
    ...(errorName ? [`- Error type: ${errorName}`] : []),
    ...(errorMessage ? [`- Error message: ${errorMessage}`] : []),
    "",
    "Generated by the InsightFlare error page.",
  ].join("\n");

  return `https://github.com/RavelloH/InsightFlare/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}&labels=bug`;
}
function ErrorPageLayout({
  locale,
  pathname,
  copy,
  status,
  eyebrow,
  title,
  description,
  reason,
  reportUrl,
  details,
}: {
  locale: string;
  pathname: string;
  copy: AppMessages["errorPage"];
  status: 404 | 500;
  eyebrow: string;
  title: string;
  description: string;
  reason: string;
  reportUrl: string;
  details: { errorName: string; errorMessage: string } | null;
}) {
  useEffect(() => {
    document.title = `${title} - ${APP_NAME}`;
  }, [title]);

  const rows = [
    [copy.statusLabel, String(status)],
    [copy.reasonLabel, reason],
    [copy.requestLabel, pathname],
    [copy.timestampLabel, "-"],
    [copy.diagnosticIdLabel, "-"],
  ];

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="grid min-h-svh place-items-center p-4 outline-none"
    >
      <Card
        className={`w-full max-w-xl shadow-lg ${status === 500 ? "border-destructive/30" : "border-border/80"}`}
      >
        <CardHeader className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <CardTitle
              asChild
              className="inline-flex items-center gap-2 text-lg"
            >
              <h1>
                <RiFileWarningLine
                  aria-hidden="true"
                  className={
                    status === 500 ? "size-4 text-destructive" : "size-4"
                  }
                />
                {title}
              </h1>
            </CardTitle>
            <Badge variant="destructive">{status}</Badge>
          </div>
          <CardDescription>
            <span className="mr-2 text-[11px] uppercase tracking-[0.08em]">
              {eyebrow}
            </span>
            {description}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="overflow-hidden border border-border/70">
            {rows.map(([label, value]) => (
              <div
                key={label}
                className="grid grid-cols-[112px_minmax(0,1fr)] gap-3 border-b border-border/70 px-3 py-2 last:border-b-0 sm:grid-cols-[140px_minmax(0,1fr)]"
              >
                <p className="text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
                  {label}
                </p>
                <p className="break-all font-mono text-xs">{value}</p>
              </div>
            ))}
            {details ? (
              <>
                <div className="grid grid-cols-[112px_minmax(0,1fr)] gap-3 border-b border-border/70 px-3 py-2 sm:grid-cols-[140px_minmax(0,1fr)]">
                  <p className="text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
                    {copy.errorTypeLabel}
                  </p>
                  <p className="break-all font-mono text-xs">
                    {details.errorName}
                  </p>
                </div>
                <div className="grid grid-cols-[112px_minmax(0,1fr)] gap-3 px-3 py-2 sm:grid-cols-[140px_minmax(0,1fr)]">
                  <p className="text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
                    {copy.errorMessageLabel}
                  </p>
                  <p className="break-words font-mono text-xs text-muted-foreground">
                    {details.errorMessage}
                  </p>
                </div>
              </>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 border-t border-border/70 pt-4 sm:flex-row sm:justify-end">
            <Button variant="outline" asChild>
              <Link href={`/${locale}/app`}>
                <RiHome4Line data-icon="inline-start" />
                {copy.homeAction}
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href={reportUrl} target="_blank" rel="noreferrer">
                <RiGithubLine data-icon="inline-start" />
                {copy.reportAction}
              </Link>
            </Button>
          </div>
          <p className="text-right text-[11px] text-muted-foreground">
            {copy.reportHint}
          </p>
        </CardContent>
      </Card>
    </main>
  );
}

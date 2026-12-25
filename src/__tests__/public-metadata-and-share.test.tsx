import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routerState = vi.hoisted(() => ({
  pathname: "/en/missing-page",
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
  }),
  createRootRoute: (options: Record<string, unknown>) => ({
    options,
    useLoaderData: () => ({}),
  }),
  HeadContent: () => null,
  notFound: () => new Error("notFound"),
  Outlet: () => null,
  ScriptOnce: () => null,
  Scripts: () => null,
  useLocation: (opts?: {
    select?: (location: { pathname: string; searchStr: string }) => unknown;
  }) => {
    const location = { pathname: routerState.pathname, searchStr: "" };
    return opts?.select ? opts.select(location) : location;
  },
}));

vi.mock("@/lib/router", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  usePathname: () => "/zh/share/demo-slug",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/lib/image", () => ({
  default: ({ alt, src }: { alt: string; src: string }) => (
    <img alt={alt} src={src} />
  ),
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({
    theme: "system",
    resolvedTheme: "light",
    setTheme: vi.fn(),
  }),
}));

vi.mock("@/components/dashboard/shell/dashboard-header-controls", () => ({
  DashboardHeaderControls: () => <div data-testid="header-controls" />,
}));

vi.mock("@/lib/external-services.functions", () => ({
  loadExternalServices: vi.fn(),
}));

import { ShareHeader } from "@/components/dashboard/sharing/share-header";
import { APP_NAME } from "@/lib/constants";
import { type Locale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import errorPages from "@/lib/i18n/generated/error-pages";
import { getMessages } from "@/lib/i18n/messages";
import { ErrorPage, NotFoundPage } from "@/routes/__root";
import { Route as LocaleRoute } from "@/routes/$locale";
import { Route as ShareBrowsersRoute } from "@/routes/$locale.share.$slug.browsers";
import { Route as ShareCampaignsRoute } from "@/routes/$locale.share.$slug.campaigns";
import { Route as ShareDevicesRoute } from "@/routes/$locale.share.$slug.devices";
import { Route as ShareGeoRoute } from "@/routes/$locale.share.$slug.geo";
import { Route as ShareIndexRoute } from "@/routes/$locale.share.$slug.index";
import { Route as SharePagesRoute } from "@/routes/$locale.share.$slug.pages";
import { Route as SharePerformanceRoute } from "@/routes/$locale.share.$slug.performance";
import { Route as ShareReferrersRoute } from "@/routes/$locale.share.$slug.referrers";
import { Route as ShareRetentionRoute } from "@/routes/$locale.share.$slug.retention";

type HeadFn = (args: {
  match: {
    context: {
      locale: Locale;
      messages: ReturnType<typeof getMessages>;
      shareContext: { site: { name: string } };
    };
  };
}) => { meta?: Array<{ title?: string; name?: string; content?: string }> };

describe("public HTML metadata and share routes", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    routerState.pathname = "/en/missing-page";
    document.title = APP_NAME;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("emits localized meta descriptions from $locale.tsx for every supported locale", () => {
    const head = (LocaleRoute.options as unknown as { head: HeadFn }).head;
    const descriptions = new Map<Locale, string>();

    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const result = head({
        match: {
          context: {
            locale,
            messages,
            shareContext: { site: { name: "Docs" } },
          },
        },
      });
      const description = result.meta?.find(
        (entry) => entry.name === "description",
      )?.content;
      expect(description).toBe(messages.appDescription);
      expect(description).toBeTruthy();
      descriptions.set(locale, description!);
    }

    expect(descriptions.get("zh")).not.toBe(descriptions.get("en"));
    expect(descriptions.get("zh-tw")).not.toBe(descriptions.get("en"));
    expect(descriptions.get("ja")).not.toBe(descriptions.get("en"));
  });

  it("updates document.title on NotFoundPage and ErrorPage across locales", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      routerState.pathname = `/${locale}/does-not-exist`;
      await act(async () => root.render(<NotFoundPage />));
      expect(document.title).toBe(
        `${errorPages[locale].notFoundTitle} - ${APP_NAME}`,
      );

      await act(async () =>
        root.render(<ErrorPage error={new Error("Boom")} />),
      );
      expect(document.title).toBe(
        `${errorPages[locale].errorTitle} - ${APP_NAME}`,
      );
    }
  });

  it("exports localized titles for the shared index and all eight shared subpages", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const context = {
        locale,
        messages,
        shareContext: { site: { name: "Acme Docs" } },
      };

      const indexHead = (ShareIndexRoute.options as unknown as { head: HeadFn })
        .head;
      expect(indexHead({ match: { context } }).meta?.[0]?.title).toBe(
        `Acme Docs - ${APP_NAME}`,
      );

      const subpageRoutes = [
        [messages.browsers.title, ShareBrowsersRoute],
        [messages.campaigns.title, ShareCampaignsRoute],
        [messages.devices.title, ShareDevicesRoute],
        [messages.geo.title, ShareGeoRoute],
        [messages.pages.title, SharePagesRoute],
        [messages.performance.title, SharePerformanceRoute],
        [messages.referrers.title, ShareReferrersRoute],
        [messages.retention.title, ShareRetentionRoute],
      ] as const;

      for (const [sectionTitle, route] of subpageRoutes) {
        const head = (route.options as unknown as { head?: HeadFn }).head;
        expect(head).toBeTypeOf("function");
        const title = head!({ match: { context } }).meta?.[0]?.title;
        expect(title).toBe(`${sectionTitle} · Acme Docs - ${APP_NAME}`);
      }
    }
  });

  it("renders ShareHeader with InsightFlare and without the stale V1 suffix", async () => {
    await act(async () =>
      root.render(
        <LayerManagerProvider>
          <ShareHeader
            locale="zh"
            messages={getMessages("zh")}
            publicSiteId="pub-1"
            siteName="Acme Docs"
          />
        </LayerManagerProvider>,
      ),
    );

    const brandLink = container.querySelector("a");
    expect(brandLink?.textContent).toContain("InsightFlare");
    expect(brandLink?.textContent).not.toContain("V1");
  });
});

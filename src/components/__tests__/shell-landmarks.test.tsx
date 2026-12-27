// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  Sidebar,
  SidebarContent,
  SidebarInset,
  SidebarProvider,
} from "@insightflare/ui/sidebar";
import { UiLabelsProvider } from "@insightflare/ui/ui-labels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-transition", () => ({
  PageTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/router", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  usePathname: () => "/en/app/team-a/site-a/sessions",
}));

const location = vi.hoisted(() => ({ search: "" }));
vi.mock("@/lib/dashboard/client/history", () => ({
  useLiveSearchParams: () => new URLSearchParams(location.search),
}));

import { AppShellLayout } from "@/components/app-shell-layout";
import { AnalyticsTabs } from "@/components/dashboard/common/analytics-tabs";
import {
  LazyGeoCityBreadcrumbLabel,
  LazyGeoRegionBreadcrumbLabel,
} from "@/components/dashboard/geo/lazy-geo-location-label";
import {
  handleSkipToMainContent,
  isTokenFragmentAuthRoute,
  MAIN_CONTENT_ID,
} from "@/lib/skip-link";

describe("shell landmarks and navigation accessibility", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("renders desktop and non-collapsible Sidebar as an aside landmark with overridable aria-label", async () => {
    await act(async () => {
      root.render(
        <UiLabelsProvider labels={{ sidebarTitle: "Sidebar" }}>
          <SidebarProvider>
            <Sidebar collapsible="icon">
              <SidebarContent>Desktop nav</SidebarContent>
            </Sidebar>
          </SidebarProvider>
        </UiLabelsProvider>,
      );
    });

    const desktopAside = host.querySelector(
      'aside[data-slot="sidebar-container"]',
    );
    expect(desktopAside).not.toBeNull();
    expect(desktopAside?.getAttribute("aria-label")).toBe("Sidebar");

    await act(async () => {
      root.render(
        <SidebarProvider>
          <Sidebar collapsible="none" aria-label="Custom navigation">
            <SidebarContent>Static nav</SidebarContent>
          </Sidebar>
        </SidebarProvider>,
      );
    });

    const staticAside = host.querySelector('aside[data-slot="sidebar"]');
    expect(staticAside).not.toBeNull();
    expect(staticAside?.getAttribute("aria-label")).toBe("Custom navigation");
  });

  it("defaults SidebarInset to main and supports as='div'", async () => {
    await act(async () => {
      root.render(
        <SidebarProvider>
          <SidebarInset>Default inset</SidebarInset>
        </SidebarProvider>,
      );
    });

    expect(
      host.querySelector('main[data-slot="sidebar-inset"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(
        <SidebarProvider>
          <SidebarInset as="div">Div inset</SidebarInset>
        </SidebarProvider>,
      );
    });

    expect(host.querySelector('div[data-slot="sidebar-inset"]')).not.toBeNull();
    expect(host.querySelector("main")).toBeNull();
  });

  it("renders AppShellLayout with header outside main#main-content and no nested main", async () => {
    await act(async () => {
      root.render(
        <AppShellLayout
          sidebar={
            <Sidebar collapsible="icon">
              <SidebarContent>Nav</SidebarContent>
            </Sidebar>
          }
          header={<div>Header bar</div>}
        >
          <div>Page content</div>
        </AppShellLayout>,
      );
    });

    const mains = host.querySelectorAll("main");
    expect(mains).toHaveLength(1);
    const main = mains[0]!;
    expect(main.id).toBe("main-content");
    expect(main.getAttribute("tabindex")).toBe("-1");

    const header = host.querySelector("header");
    expect(header).not.toBeNull();
    expect(main.contains(header)).toBe(false);
    expect(
      host.querySelector('aside[data-slot="sidebar-container"]'),
    ).not.toBeNull();
  });

  it("provides fallback and explicit aria-label and aria-current='page' on AnalyticsTabs", async () => {
    const items = [
      {
        key: "overview" as const,
        href: "/en/app/team-a/site-a",
        label: "Overview",
      },
      {
        key: "sessions" as const,
        href: "/en/app/team-a/site-a/sessions",
        label: "Sessions",
      },
    ];

    await act(async () => {
      root.render(<AnalyticsTabs items={items} />);
    });

    const fallbackNav = host.querySelector("nav");
    expect(fallbackNav?.getAttribute("aria-label")).toBe("Section navigation");

    const links = host.querySelectorAll("a");
    expect(links[0]?.getAttribute("aria-current")).toBeNull();
    expect(links[1]?.getAttribute("aria-current")).toBe("page");

    await act(async () => {
      root.render(<AnalyticsTabs label="Primary navigation" items={items} />);
    });

    expect(host.querySelector("nav")?.getAttribute("aria-label")).toBe(
      "Primary navigation",
    );
  });

  it("marks the default tab for an unknown query value, not the last one", async () => {
    const tab = (value: string, queryDefault = false) => ({
      key: `perf-${value}` as "perf-overview" | "perf-hotspots" | "perf-errors",
      href: "/en/app/team-a/site-a/sessions",
      label: value,
      queryKey: "perfTab",
      queryValue: value,
      queryDefault,
    });
    const current = async (search: string) => {
      location.search = search;
      // A new list, as the mocked search parameters do not notify.
      const items = [tab("errors"), tab("overview", true), tab("hotspots")];
      await act(async () => root.render(<AnalyticsTabs items={items} />));
      return host.querySelector("[aria-current='page']")?.textContent;
    };
    expect(await current("perfTab=hotspots")).toBe("hotspots");
    expect(await current("perfTab=invalid")).toBe("overview");
    location.search = "";
  });

  it("marks tabs with a dot in the color of what it stands for", async () => {
    const show = (noticed: boolean) =>
      act(async () =>
        root.render(
          <AnalyticsTabs
            items={[
              {
                key: "insights",
                href: "/insights",
                label: "Insights",
                notice: noticed
                  ? { label: "Important changes", tone: "news" }
                  : undefined,
              },
              {
                key: "settings-basic",
                href: "/settings",
                label: "Basic",
                notice: noticed
                  ? { label: "Unsaved changes", tone: "pending" }
                  : undefined,
              },
            ]}
          />,
        ),
      );
    const texts = () =>
      Array.from(host.querySelectorAll("a")).map((link) => link.textContent);

    await show(false);
    expect(texts()).toEqual(["Insights", "Basic"]);

    await show(true);
    await vi.waitFor(() =>
      expect(texts()).toEqual([
        "InsightsImportant changes",
        "BasicUnsaved changes",
      ]),
    );
    const [insights, basic] = Array.from(host.querySelectorAll("a"));
    expect(insights!.querySelector(".bg-success-indicator")).not.toBeNull();
    expect(basic!.querySelector(".bg-warning-indicator")).not.toBeNull();

    await show(false);
    await vi.waitFor(() => expect(texts()).toEqual(["Insights", "Basic"]));
  });

  it("renders geo region and city labels as plain spans without nav landmarks", async () => {
    await act(async () => {
      root.render(
        <div>
          <LazyGeoRegionBreadcrumbLabel
            locale="en"
            countryLabel="United States"
            countryIconName={null}
            regionLabel="California"
            countryCode="US"
            stateCode="CA"
            hideRegion={false}
          />
          <LazyGeoCityBreadcrumbLabel
            locale="en"
            countryLabel="United States"
            countryIconName={null}
            regionLabel="California"
            cityLabel="San Francisco"
            cityNameDefault="San Francisco"
            countryCode="US"
            stateCode="CA"
            hideRegion={false}
            hideCity={false}
          />
        </div>,
      );
    });

    expect(host.querySelectorAll("nav")).toHaveLength(0);
    expect(host.querySelectorAll('[role="link"]')).toHaveLength(0);
    expect(host.textContent).toContain("United States");
    expect(host.textContent).toContain("California");
    expect(host.textContent).toContain("San Francisco");
    const separators = host.querySelectorAll('[aria-hidden="true"]');
    expect(separators.length).toBeGreaterThanOrEqual(3);
  });

  it("scopes the root skip link off token-fragment auth routes", () => {
    expect(isTokenFragmentAuthRoute("/en/invite")).toBe(true);
    expect(isTokenFragmentAuthRoute("/zh/invite")).toBe(true);
    expect(isTokenFragmentAuthRoute("/invite")).toBe(true);
    expect(isTokenFragmentAuthRoute("/en/reset-password")).toBe(true);
    expect(isTokenFragmentAuthRoute("/ja/reset-password/")).toBe(true);
    expect(isTokenFragmentAuthRoute("/reset-password")).toBe(true);

    expect(isTokenFragmentAuthRoute("/en/login")).toBe(false);
    expect(isTokenFragmentAuthRoute("/en/authorize")).toBe(false);
    expect(isTokenFragmentAuthRoute("/en/app")).toBe(false);
    expect(isTokenFragmentAuthRoute("/en/app/team/manage/invites")).toBe(false);
    expect(isTokenFragmentAuthRoute("/en/ui/button")).toBe(false);
    // Teams and sites may have these names.
    expect(isTokenFragmentAuthRoute("/en/app/invite")).toBe(false);
    expect(isTokenFragmentAuthRoute("/en/app/reset-password/settings")).toBe(
      false,
    );
  });

  it("moves focus to #main-content without altering window.location.hash", async () => {
    window.history.replaceState(null, "", "/en/login#preserved-token");

    await act(async () => {
      root.render(
        <div>
          <a
            href={`#${MAIN_CONTENT_ID}`}
            data-skip-to-main="true"
            onClick={handleSkipToMainContent}
          >
            Skip to main content
          </a>
          <main id={MAIN_CONTENT_ID} tabIndex={-1}>
            Main content
          </main>
        </div>,
      );
    });

    const link = host.querySelector(
      'a[data-skip-to-main="true"]',
    ) as HTMLAnchorElement;
    const main = host.querySelector(`#${MAIN_CONTENT_ID}`) as HTMLElement;
    expect(link).not.toBeNull();
    expect(main).not.toBeNull();

    let defaultPrevented = false;
    await act(async () => {
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      link.dispatchEvent(event);
      defaultPrevented = event.defaultPrevented;
    });

    expect(defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(main);
    expect(window.location.hash).toBe("#preserved-token");
  });
});

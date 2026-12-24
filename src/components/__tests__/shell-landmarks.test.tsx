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

vi.mock("@/lib/dashboard/client/history", () => ({
  useLiveSearchParams: () => new URLSearchParams(),
}));

import { AppShellLayout } from "@/components/app-shell-layout";
import { AnalyticsTabs } from "@/components/dashboard/common/analytics-tabs";
import {
  LazyGeoCityBreadcrumbLabel,
  LazyGeoRegionBreadcrumbLabel,
} from "@/components/dashboard/geo/lazy-geo-location-label";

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
});

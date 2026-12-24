import type { ReactNode } from "react";
import {
  OverlayScrollbar,
  PERSISTENT_VERTICAL_SCROLLBAR_OPTIONS,
} from "@insightflare/ui/overlay-scrollbar";
import { SidebarInset, SidebarProvider } from "@insightflare/ui/sidebar";

import { HeaderReveal } from "@/components/header-reveal";
import { PageFooterProvider } from "@/components/page-footer";
import { PageTransition } from "@/components/page-transition";
import { cn } from "@/lib/utils";

interface AppShellLayoutProps {
  sidebar: ReactNode;
  header: ReactNode;
  /** A separate bar that slides out from under the header, and back. */
  subheader?: ReactNode;
  children: ReactNode;
  contentAs?: "div" | "main";
  contentClassName?: string;
  contentDataAttributes?: Record<string, string>;
}

/**
 * The router finds a scroll container by its position in the document, which
 * shifts while a menu or drawer is open. The name keeps the page's own.
 */
const nameScrollContainer = (element: HTMLDivElement | null) => {
  element?.setAttribute("data-scroll-restoration-id", "page");
};

/** Shared application frame for production pages and internal UI tools. */
export function AppShellLayout({
  sidebar,
  header,
  subheader,
  children,
  contentAs: Content = "main",
  contentClassName,
  contentDataAttributes,
}: AppShellLayoutProps) {
  return (
    <SidebarProvider>
      {sidebar}
      <SidebarInset as="div" className="h-svh min-h-0 overflow-hidden">
        <PageFooterProvider>
          <OverlayScrollbar
            axis="vertical"
            className="h-full min-h-0 flex-1"
            viewportClassName="h-full min-h-0"
            contentClassName="flex min-h-full flex-col"
            options={PERSISTENT_VERTICAL_SCROLLBAR_OPTIONS}
            data-page-scroll-container=""
            scrollElementRef={nameScrollContainer}
          >
            <header className="sticky top-0 z-20">
              <div className="relative z-10 border-b bg-background/90 backdrop-blur">
                {header}
              </div>
              <HeaderReveal
                open={Boolean(subheader)}
                className="shrink-0 border-b bg-background/90 backdrop-blur"
              >
                {subheader}
              </HeaderReveal>
            </header>
            <Content
              id="main-content"
              tabIndex={-1}
              {...contentDataAttributes}
              className={cn("min-w-0 w-full outline-none", contentClassName)}
            >
              <PageTransition>{children}</PageTransition>
            </Content>
          </OverlayScrollbar>
        </PageFooterProvider>
      </SidebarInset>
    </SidebarProvider>
  );
}

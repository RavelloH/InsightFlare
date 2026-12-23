import type { ReactNode } from "react";
import {
  OverlayScrollbar,
  PERSISTENT_VERTICAL_SCROLLBAR_OPTIONS,
} from "@insightflare/ui/overlay-scrollbar";
import { SidebarInset, SidebarProvider } from "@insightflare/ui/sidebar";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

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

/** Shared application frame for production pages and internal UI tools. */
export function AppShellLayout({
  sidebar,
  header,
  subheader,
  children,
  contentAs: Content = "div",
  contentClassName,
  contentDataAttributes,
}: AppShellLayoutProps) {
  const reducedMotion = useReducedMotion();
  return (
    <SidebarProvider>
      {sidebar}
      <SidebarInset className="h-svh min-h-0 overflow-hidden">
        <OverlayScrollbar
          axis="vertical"
          className="h-full min-h-0 flex-1"
          viewportClassName="h-full min-h-0"
          contentClassName="flex min-h-full flex-col"
          options={PERSISTENT_VERTICAL_SCROLLBAR_OPTIONS}
          data-page-scroll-container=""
        >
          <header className="sticky top-0 z-20">
            <div className="relative z-10 border-b bg-background/90 backdrop-blur">
              {header}
            </div>
            <AnimatePresence initial={false}>
              {subheader && (
                <motion.div
                  key="subheader"
                  data-subheader
                  // Anchored to the bottom, so it moves with the opening edge.
                  className="flex flex-col justify-end overflow-hidden"
                  initial={{ height: 0 }}
                  animate={{ height: "auto" }}
                  exit={{ height: 0 }}
                  transition={{
                    duration: reducedMotion ? 0 : 0.24,
                    ease: "easeInOut",
                  }}
                >
                  <div className="shrink-0 border-b bg-background/90 backdrop-blur">
                    {subheader}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </header>
          <Content
            {...contentDataAttributes}
            className={cn("min-w-0 w-full", contentClassName)}
          >
            <PageTransition>{children}</PageTransition>
          </Content>
        </OverlayScrollbar>
      </SidebarInset>
    </SidebarProvider>
  );
}

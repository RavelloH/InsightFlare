import { type ReactNode, useId, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  RiArrowDownSLine,
  RiExternalLinkLine,
  RiRocketLine,
} from "@remixicon/react";
import { useReducedMotion } from "motion/react";

import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

export function AnalyticsEngineDeployAction({
  locale,
  messages,
}: {
  locale: Locale;
  messages: AppMessages;
}) {
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-3 border border-foreground/10 bg-background/40 p-3">
      <p className="min-w-0 flex-[1_1_12rem] text-xs/relaxed text-muted-foreground">
        {messages.onboarding.aeDeployDescription}
      </p>
      <Button asChild className="shrink-0">
        <a
          href={`https://deploy.insightflare.net/${locale}?utm_source=insightflare_app&utm_medium=product&utm_campaign=deploy&utm_content=analytics_engine_setup`}
          target="_blank"
          rel="noreferrer"
        >
          <RiRocketLine data-icon="inline-start" />
          {messages.onboarding.aeDeployAction}
          <RiExternalLinkLine data-icon="inline-end" />
        </a>
      </Button>
    </div>
  );
}

export function AnalyticsEngineManualSetup({
  messages,
  children,
  initialOpen = false,
}: {
  messages: AppMessages;
  children: ReactNode;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const contentId = useId();
  const reducedMotion = useReducedMotion();
  return (
    <div className="w-full">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-center justify-between gap-2 border-t border-foreground/10 py-3 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        {messages.onboarding.aeManual}
        <RiArrowDownSLine
          className={cn(
            "size-4 shrink-0 transition-transform motion-reduce:transition-none",
            open ? "rotate-180" : "rotate-0",
          )}
          aria-hidden
        />
      </button>
      <div id={contentId}>
        <AutoResizer
          initial={false}
          duration={reducedMotion ? 0 : 0.24}
          className="relative"
        >
          <AutoTransition
            initial={false}
            transitionKey={open ? "open" : "closed"}
            type="fade"
            duration={reducedMotion ? 0 : 0.16}
          >
            {open ? (
              <div className="space-y-3 pb-3">
                <p className="text-xs/relaxed text-muted-foreground">
                  {messages.onboarding.aeManualDescription}
                </p>
                {children}
              </div>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </div>
    </div>
  );
}

export const analyticsEngineGuideLinks = {
  0: { label: "Cloudflare Dashboard", href: "https://dash.cloudflare.com/" },
  2: {
    label: "API Tokens",
    href: "https://dash.cloudflare.com/profile/api-tokens",
  },
};

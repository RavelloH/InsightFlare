import { type ReactNode } from "react";
import { Button } from "@insightflare/ui/button";
import { Disclosure } from "@insightflare/ui/disclosure";
import { RiExternalLinkLine, RiRocketLine } from "@remixicon/react";

import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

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
      <Button asChild size="default" className="w-full shrink-0 sm:w-auto">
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
  return (
    <Disclosure
      title={messages.onboarding.aeManual}
      defaultOpen={initialOpen}
      className="w-full"
      contentClassName="pb-3"
    >
      <p>{messages.onboarding.aeManualDescription}</p>
      {children}
    </Disclosure>
  );
}

export const analyticsEngineGuideLinks = {
  0: { label: "Cloudflare Dashboard", href: "https://dash.cloudflare.com/" },
  2: {
    label: "API Tokens",
    href: "https://dash.cloudflare.com/profile/api-tokens",
  },
};

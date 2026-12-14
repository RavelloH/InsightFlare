import type { ReactNode } from "react";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import {
  RiDatabase2Line,
  RiExternalLinkLine,
  RiSettings3Line,
} from "@remixicon/react";

import { SystemSettingsGuideDialog } from "@/components/dashboard/system-settings/system-settings-guide-dialog";
import {
  aeOnboardingPreview,
  type AeSetupReason,
} from "@/lib/dashboard/onboarding-preview";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

import {
  AnalyticsEngineDeployAction,
  analyticsEngineGuideLinks,
  AnalyticsEngineManualSetup,
} from "./analytics-engine-setup-actions";

export interface AeSetupState {
  reason: AeSetupReason;
  enableUrl: string;
}

export function FeatureSetupPanel({
  title,
  description,
  icon,
  actions,
  children,
  className,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  actions: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("min-w-0 gap-0 py-0", className)}>
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center border border-foreground/10 bg-background/40 text-muted-foreground">
            {icon}
          </div>
          <div className="min-w-0 space-y-1">
            <h2 className="text-sm font-medium">{title}</h2>
            <p className="text-xs/relaxed text-muted-foreground">
              {description}
            </p>
          </div>
        </div>
        <div className="min-w-0 space-y-3">{actions}</div>
        {children}
      </CardContent>
    </Card>
  );
}

export function AnalyticsEngineSetup({
  locale,
  messages,
  setup,
  feature,
  children,
  className,
}: {
  locale: Locale;
  messages: AppMessages;
  setup: AeSetupState;
  feature: "requests" | "performance";
  children?: ReactNode;
  className?: string;
}) {
  const copy = messages.onboarding;
  const settings = messages.systemSettings;
  const request = messages.requestObservation;
  const performance = messages.systemPerformance;
  const { reason } = setup;
  const title =
    reason === "disabled"
      ? copy.aeEnable
      : reason === "writer_not_bound"
        ? copy.aeBinding
        : copy.aeConnect;
  const description =
    reason === "disabled"
      ? settings.analyticsEngineDisabledDescription
      : reason === "writer_not_bound"
        ? feature === "requests"
          ? settings.analyticsEngineDisabledDescription
          : performance.status.writerNotBound
        : feature === "requests"
          ? copy.aeRequestReaderMissing
          : performance.status.readerNotConfigured;
  return (
    <FeatureSetupPanel
      title={title}
      description={description}
      icon={<RiDatabase2Line className="size-6" aria-hidden />}
      className={cn(
        feature === "performance" && "mx-auto w-full max-w-2xl",
        className,
      )}
      actions={
        <>
          <AnalyticsEngineDeployAction locale={locale} messages={messages} />
          <AnalyticsEngineManualSetup messages={messages}>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {reason === "disabled" ? (
                <Button
                  variant="outline"
                  size="default"
                  className="w-full"
                  asChild
                >
                  <a
                    href={
                      setup.enableUrl ||
                      "https://dash.cloudflare.com/?to=/:account/workers/analytics-engine"
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    <RiExternalLinkLine data-icon="inline-start" />
                    {request.openAnalyticsEngine}
                  </a>
                </Button>
              ) : reason === "writer_not_bound" ? (
                <Button
                  variant="outline"
                  size="default"
                  className="w-full"
                  asChild
                >
                  <a
                    href="https://insightflare.net/docs"
                    target="_blank"
                    rel="noreferrer"
                  >
                    <RiExternalLinkLine data-icon="inline-start" />
                    {copy.deployDocs}
                  </a>
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="default"
                  className="w-full"
                  asChild
                >
                  <Link
                    href={`/${locale}/app/manage/system-settings#analytics-engine`}
                  >
                    <RiSettings3Line data-icon="inline-start" />
                    {request.openSettings}
                  </Link>
                </Button>
              )}
              <SystemSettingsGuideDialog
                triggerLabel={copy.guide}
                triggerClassName="w-full"
                title={settings.analyticsEngineGuideTitle}
                description={settings.analyticsEngineGuideDescription}
                steps={settings.analyticsEngineGuideSteps}
                links={analyticsEngineGuideLinks}
              />
            </div>
          </AnalyticsEngineManualSetup>
          {aeOnboardingPreview() && (
            <p className="border-t border-foreground/10 pt-3 text-[11px] text-muted-foreground">
              {copy.preview}
            </p>
          )}
        </>
      }
    >
      {children}
    </FeatureSetupPanel>
  );
}

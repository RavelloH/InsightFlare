import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  RiGlobalLine,
  RiPulseLine,
  RiRadarLine,
  RiRobot2Line,
} from "@remixicon/react";
import { useReducedMotion } from "motion/react";

import {
  type AeSetupState,
  AnalyticsEngineSetup,
} from "@/components/dashboard/common/feature-setup-panel";
import { GeoPointsMapIsland } from "@/components/dashboard/geo/geo-points-map-island";
import { useHydrated } from "@/hooks/use-hydrated";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { requestObservationUiLabels } from "./model";

const points = [
  { latitude: 35.7, longitude: 139.7, country: "JP", pointCount: 18 },
  { latitude: 37.8, longitude: -122.4, country: "US", pointCount: 22 },
  { latitude: 40.7, longitude: -74, country: "US", pointCount: 13 },
  { latitude: 51.5, longitude: -0.1, country: "GB", pointCount: 17 },
  { latitude: 50.1, longitude: 8.7, country: "DE", pointCount: 11 },
  { latitude: 1.3, longitude: 103.8, country: "SG", pointCount: 10 },
  { latitude: -33.9, longitude: 151.2, country: "AU", pointCount: 7 },
  { latitude: 37.6, longitude: 127, country: "KR", pointCount: 9 },
];
function GlobeFallback() {
  return (
    <svg
      aria-hidden
      className="h-full w-full text-muted-foreground/30"
      viewBox="0 0 300 300"
    >
      <circle cx="150" cy="150" r="133" fill="currentColor" opacity=".12" />
      <g fill="none" stroke="currentColor" strokeWidth=".7">
        <circle cx="150" cy="150" r="133" />
        {[45, 90, 120].map((r) => (
          <ellipse key={r} cx="150" cy="150" rx={r} ry="133" />
        ))}
        {[45, 90, 120].map((r) => (
          <ellipse key={r} cx="150" cy="150" rx="133" ry={r} />
        ))}
        <path d="M17 150H283M150 17V283" />
      </g>
    </svg>
  );
}
export function RequestObservationSetup({
  locale,
  messages,
  setup,
}: {
  locale: Locale;
  messages: AppMessages;
  setup: AeSetupState;
}) {
  const copy = messages.requestObservation;
  const ui = requestObservationUiLabels(locale, copy);
  const hydrated = useHydrated();
  const reducedMotion = useReducedMotion();
  const features = [
    {
      Icon: RiRadarLine,
      title: ui.normalRequests,
      description: messages.onboarding.requestNormalDescription,
    },
    {
      Icon: RiRobot2Line,
      title: ui.botRequests,
      description: messages.onboarding.requestBotDescription,
    },
    {
      Icon: RiGlobalLine,
      title: copy.uniqueCountries,
      description: messages.onboarding.requestGeoDescription,
    },
    {
      Icon: RiPulseLine,
      title: copy.overviewLabels.latencyTitle,
      description: messages.onboarding.requestLatencyDescription,
    },
  ];
  return (
    <div className="space-y-6 pb-6">
      <div className="relative isolate flex flex-col overflow-hidden bg-background px-4 pt-4 pb-4 md:min-h-[min(72svh,calc(100svh-10.5rem))] md:px-6 md:pt-6">
        <div
          className="relative order-2 h-64 md:absolute md:inset-y-0 md:right-0 md:h-full md:w-[65%]"
          aria-hidden="true"
        >
          <div className="absolute inset-0 pointer-events-none">
            {hydrated ? (
              <GeoPointsMapIsland
                locale={locale}
                messages={messages}
                points={points}
                projectionMode="globe"
                autoRotate={!reducedMotion}
                countryHoverEnabled={false}
                heightClassName="h-full"
                bordered={false}
              />
            ) : (
              <GlobeFallback />
            )}
          </div>
          <div className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-background to-transparent" />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-background to-transparent" />
        </div>
        <div className="relative z-10 order-1 min-w-0 pr-16 md:pr-24">
          <h1 className="text-2xl font-semibold tracking-tight">
            {copy.title}
          </h1>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            {ui.pageSubtitle}
          </p>
        </div>
        <div className="absolute right-4 top-4 text-xs text-muted-foreground md:right-6 md:top-6">
          {messages.onboarding.featurePreview}
        </div>
        <div className="relative z-10 order-3 min-w-0 md:flex md:flex-1 md:items-center md:py-6">
          <AnalyticsEngineSetup
            locale={locale}
            messages={messages}
            setup={setup}
            feature="requests"
            className="w-full md:w-[40%] md:max-w-md"
          />
        </div>
      </div>
      <div className="mx-auto grid w-full max-w-[1400px] gap-4 px-4 sm:grid-cols-2 md:px-6 xl:grid-cols-4">
        {features.map(({ Icon, title, description }) => (
          <Card key={title}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Icon className="size-4" />
                {title}
              </CardTitle>
              <CardDescription>{description}</CardDescription>
            </CardHeader>
          </Card>
        ))}
      </div>
    </div>
  );
}

import { type ReactNode, useCallback } from "react";
import { FlagIcon } from "@insightflare/product-ui/flag-icon";

import { TrafficChannelIcon } from "@/components/dashboard/common/traffic-channel-icon";
import { GeoPlaceLabel } from "@/components/dashboard/custom-dashboards/geo-place-label";
import { resolveDeviceTypeMeta } from "@/components/dashboard/journeys/journey-display";
import {
  resolveGeoCityBreadcrumbData,
  resolveGeoRegionBreadcrumbData,
} from "@/components/dashboard/site-pages/overview/overview-filter-model";
import {
  DomainOrUrlIcon,
  resolveBrowserLogoIconName,
  resolveOsLogoIconName,
  resolveTechnologyIconSource,
  resolveTimezoneDisplayLabel,
} from "@/components/dashboard/site-pages/overview/overview-labels";
import { sanitizeHostname } from "@/components/dashboard/site-pages/overview/overview-url";
import {
  TRAFFIC_CHANNEL_IDS,
  type TrafficChannelId,
} from "@/lib/analytics/traffic-channel-rules";
import { decodeUrlDisplayValue } from "@/lib/dashboard/url-display";
import {
  resolveContinentLabel,
  resolveCountryFlagCode,
  resolveCountryLabel,
  resolveLanguageLabel,
} from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { HoverHint } from "./hover-hint";

export interface CategoryPresentation {
  readonly label: string;
  readonly icon: ReactNode;
  /** Paths, hosts and event names read better in the mono face. */
  readonly mono: boolean;
  /**
   * A richer label for list rows, drawn in place of `label` and `icon`:
   * regions and cities show a flag and the place's own name, translated
   * once the row scrolls into view. `label`
   * stays the plain text for charts, legends and exports.
   */
  readonly node?: ReactNode;
}

const DIRECT_VALUES = new Set(["", "__direct__"]);

function TechnologyIcon({ name }: { name: string | null }) {
  const source = name ? resolveTechnologyIconSource(name) : null;
  if (!source) return null;
  return (
    <img
      key={source.src}
      src={source.src}
      alt=""
      width={16}
      height={16}
      data-adaptive-icon-inversion={source.invertInDark || undefined}
      className={cn(
        "block size-4 shrink-0 object-contain",
        source.invertInDark && "dark:invert",
      )}
      loading="lazy"
      decoding="async"
      onError={(event) => {
        const target = event.currentTarget;
        if (target.dataset.fallbackApplied === "true") return;
        target.dataset.fallbackApplied = "true";
        target.src = source.fallbackSrc;
      }}
    />
  );
}

/**
 * Display labels and leading icons for category rows, matching the analysis
 * pages (favicons, flags, browser/OS logos, channel and device icons). Keys
 * and filter values stay raw; only presentation changes.
 */
export function useCategoryPresentation(
  dimension: unknown,
  locale: Locale,
  messages: AppMessages,
): (raw: string) => CategoryPresentation {
  return useCallback(
    (raw: string): CategoryPresentation => {
      const value = raw.trim();
      const unknown = messages.common.unknown;
      switch (dimension) {
        case "page.path":
        case "page.entry":
        case "page.exit":
        case "page.hostname":
          return {
            label: value ? decodeUrlDisplayValue(value) : unknown,
            icon: null,
            mono: true,
          };
        case "event.name":
          return { label: value || unknown, icon: null, mono: true };
        case "source.domain": {
          const host = DIRECT_VALUES.has(value) ? "" : sanitizeHostname(value);
          return {
            label: host || messages.overview.direct,
            icon: host ? (
              <DomainOrUrlIcon label={host} unknownLabel={unknown} />
            ) : (
              <TrafficChannelIcon channel="direct" />
            ),
            mono: Boolean(host),
          };
        }
        case "source.link":
          return DIRECT_VALUES.has(value)
            ? {
                label: messages.overview.direct,
                icon: <TrafficChannelIcon channel="direct" />,
                mono: false,
              }
            : {
                label: decodeUrlDisplayValue(value),
                icon: <DomainOrUrlIcon label={value} unknownLabel={unknown} />,
                mono: true,
              };
        case "source.channel": {
          const channel = TRAFFIC_CHANNEL_IDS.includes(
            value as TrafficChannelId,
          )
            ? (value as TrafficChannelId)
            : "other";
          return {
            label: messages.overview.channelLabels[channel],
            icon: <TrafficChannelIcon channel={channel} />,
            mono: false,
          };
        }
        case "client.browser":
          return {
            label: value || unknown,
            icon: value ? (
              <TechnologyIcon name={resolveBrowserLogoIconName(value)} />
            ) : null,
            mono: false,
          };
        case "client.osVersion":
          return {
            label: value || unknown,
            icon: value ? (
              <TechnologyIcon name={resolveOsLogoIconName(value)} />
            ) : null,
            mono: false,
          };
        case "client.deviceType": {
          const meta = resolveDeviceTypeMeta(
            value,
            messages.common.deviceLabels,
            unknown,
          );
          return {
            label: meta.label,
            icon: <meta.Icon className="size-4 text-muted-foreground" />,
            mono: false,
          };
        }
        case "client.language":
          return {
            label: resolveLanguageLabel(value, locale, unknown).label,
            icon: null,
            mono: false,
          };
        case "client.screenSize":
          return {
            label: value && value.toLowerCase() !== "0x0" ? value : unknown,
            icon: null,
            mono: true,
          };
        case "geo.country": {
          const country = resolveCountryLabel(value, locale, unknown);
          const flag = resolveCountryFlagCode(country.code, locale);
          return {
            label: country.label,
            icon: flag ? (
              <FlagIcon
                icon={`flagpack:${flag.toLowerCase()}`}
                style={{ width: 16, height: 12 }}
                className="block shrink-0"
              />
            ) : null,
            mono: false,
          };
        }
        case "geo.continent":
          return {
            label: resolveContinentLabel(
              value,
              unknown,
              messages.common.continentLabels,
            ),
            icon: null,
            mono: false,
          };
        // Region and city values arrive as "CC::STATE::Name[::City]", the
        // same keys the overview reads, so they share its labels.
        case "geo.region": {
          const region = resolveGeoRegionBreadcrumbData(value, locale, unknown);
          const crumb = region.breadcrumb;
          return {
            label: region.displayLabel,
            icon: null,
            mono: false,
            node: (
              <GeoPlaceLabel
                locale={locale}
                countryLabel={crumb.countryLabel}
                countryIconName={crumb.countryIconName}
                regionLabel={crumb.regionLabel}
                countryCode={crumb.countryCode}
                stateCode={crumb.stateCode}
                hideRegion={crumb.hideRegion}
              />
            ),
          };
        }
        case "geo.city": {
          const city = resolveGeoCityBreadcrumbData(value, locale, unknown);
          const crumb = city.breadcrumb;
          return {
            label: city.displayLabel,
            icon: null,
            mono: false,
            ...(crumb
              ? {
                  node: (
                    <GeoPlaceLabel
                      locale={locale}
                      countryLabel={crumb.countryLabel}
                      countryIconName={crumb.countryIconName}
                      regionLabel={crumb.regionLabel}
                      cityLabel={crumb.cityLabel}
                      countryCode={crumb.countryCode}
                      stateCode={crumb.stateCode}
                      cityNameDefault={crumb.cityNameDefault}
                      hideRegion={crumb.hideRegion}
                      hideCity={crumb.hideCity}
                    />
                  ),
                }
              : {}),
          };
        }
        case "geo.timezone":
          return {
            label: resolveTimezoneDisplayLabel({
              value,
              locale,
              unknownLabel: unknown,
              timestampMs: Date.now(),
              timezoneDeltaVsLocal: messages.geo.timezoneDeltaVsLocal,
            }),
            icon: null,
            mono: false,
          };
        default:
          return { label: value || unknown, icon: null, mono: false };
      }
    },
    [dimension, locale, messages],
  );
}

/** Label with an optional 16px leading icon, truncated to one line. */
export function CategoryLabel({
  presentation,
  className,
}: {
  readonly presentation: CategoryPresentation;
  readonly className?: string;
}) {
  if (presentation.node) {
    return (
      <HoverHint content={presentation.label} whenTruncated>
        <span className={cn("block min-w-0 overflow-hidden", className)}>
          {presentation.node}
        </span>
      </HoverHint>
    );
  }
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      {presentation.icon ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center">
          {presentation.icon}
        </span>
      ) : null}
      <span
        className={cn("min-w-0 truncate", presentation.mono && "font-mono")}
      >
        {presentation.label}
      </span>
    </span>
  );
}

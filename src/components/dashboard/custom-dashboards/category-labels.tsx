import type { ReactNode } from "react";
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
  type DatasetColumn,
  type DatasetRow,
  type DatasetValue,
  readDatasetValue,
} from "@/lib/analytics/dataset";
import {
  TRAFFIC_CHANNEL_IDS,
  type TrafficChannelId,
} from "@/lib/analytics/traffic-channel-rules";
import type {
  CanvasValueDisplay,
  VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasShownValue,
  REMAINDER_COLUMN,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { decodeUrlDisplayValue } from "@/lib/dashboard/url-display";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  resolveContinentLabel,
  resolveCountryFlagCode,
  resolveCountryLabel,
  resolveLanguageLabel,
} from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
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

/** How the analysis pages show each dimension's values. */
const DIMENSION_DISPLAYS: Readonly<Record<string, CanvasValueDisplay>> = {
  "page.path": "path",
  "page.entry": "path",
  "page.exit": "path",
  "page.hostname": "path",
  "event.name": "mono",
  "source.domain": "domain",
  "source.link": "link",
  "source.channel": "channel",
  "client.browser": "browser",
  "client.osVersion": "os",
  "client.deviceType": "device",
  "client.language": "language",
  "client.screenSize": "mono",
  "geo.country": "country",
  "geo.continent": "continent",
  "geo.region": "region",
  "geo.city": "city",
  "geo.timezone": "timezone",
};

/** The same for each Explore field, by source. */
const EXPLORE_DISPLAYS: Readonly<
  Record<string, Readonly<Record<string, CanvasValueDisplay>>>
> = {
  visit: {
    pathname: "path",
    hostname: "path",
    referrerHost: "domain",
    country: "country",
    region: "region",
    city: "city",
    browser: "browser",
    os: "os",
    deviceType: "device",
  },
  event: { key: "event" },
};

/**
 * How a text column's values read when the card does not choose: as the
 * analysis pages show the dimension it holds, which a fixed report names
 * directly and an Explore query by its source and field; anything else as
 * it is.
 */
export function canvasAutoValueDisplay(
  column: Pick<DatasetColumn, "role" | "type" | "dimensionIdentity">,
): CanvasValueDisplay {
  const identity = column.dimensionIdentity;
  if (column.role !== "dimension" || column.type !== "string" || !identity)
    return "plain";
  if (!identity.startsWith("[")) return DIMENSION_DISPLAYS[identity] ?? "plain";
  try {
    const parsed = JSON.parse(identity) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    )
      return EXPLORE_DISPLAYS[parsed[0]]?.[parsed[1]] ?? "plain";
  } catch {
    return "plain";
  }
  return "plain";
}

/** How a bound field's values read: the card's choice, else its source's. */
export function canvasValueDisplay(
  field: CanvasBoundField,
  visual: VisualizationV2,
): CanvasValueDisplay {
  if (field.column.type !== "string") return "plain";
  return (
    canvasFieldOverride(field, visual)?.valueDisplay ??
    canvasAutoValueDisplay(field.column)
  );
}

/** Whether a field groups an event's records by one of their properties. */
function groupsByProperty({ role, dimensionIdentity }: DatasetColumn) {
  return role === "dimension" && /^\["property",/.test(dimensionIdentity ?? "");
}

/**
 * What a property reads as for the records that left it out. The row of the
 * smaller groups names none either, but its records did not leave it out.
 */
export function canvasOmittedText(
  field: CanvasBoundField,
  cell: DatasetValue,
  locale: Locale,
  row?: DatasetRow,
): string | undefined {
  if (
    (cell.kind === "value" && cell.value !== "") ||
    !groupsByProperty(field.column)
  )
    return undefined;
  if (
    cell.kind === "missing" &&
    field.dataset.columns.some(({ id }) => id === REMAINDER_COLUMN)
  ) {
    const marker = row && readDatasetValue(row, REMAINDER_COLUMN);
    if (marker?.kind !== "value" || marker.value !== false) return undefined;
  }
  const { card } = getRuntimeMessages(locale).customDashboards;
  return cell.kind === "missing"
    ? card.notSet
    : cell.kind === "null"
      ? card.notSetNull
      : card.notSetEmpty;
}

/**
 * A text value of a field as a chart writes it on axes, legends and tips:
 * read the way the field's value display says. Undefined for any other
 * value, which each chart formats its own way. A property that a record left
 * out is named, not drawn as a sign.
 */
export function canvasCellText(
  field: CanvasBoundField,
  cell: DatasetValue,
  locale: Locale,
  visual: VisualizationV2,
  row?: DatasetRow,
): string | undefined {
  const omitted = canvasOmittedText(field, cell, locale, row);
  if (omitted) return omitted;
  if (cell.kind !== "value" || typeof cell.value !== "string") return undefined;
  const display = canvasValueDisplay(field, visual);
  return display === "plain"
    ? cell.value
    : presentCategory(display, cell.value, locale, getRuntimeMessages(locale))
        .label;
}

/**
 * A row's value as a list draws it: the icon and face its value display
 * gives, as the analysis pages' rows. Undefined where the plain text reads
 * the same.
 */
export function canvasValueContent(
  field: CanvasBoundField,
  row: DatasetRow,
  locale: Locale,
  visual: VisualizationV2,
): ReactNode {
  const shown = canvasShownValue(field, row);
  const display = canvasValueDisplay(field, visual);
  if (
    display === "plain" ||
    shown.kind !== "value" ||
    typeof shown.value !== "string" ||
    canvasOmittedText(field, shown, locale, row)
  )
    return undefined;
  return (
    <CategoryLabel
      presentation={presentCategory(
        display,
        shown.value,
        locale,
        getRuntimeMessages(locale),
      )}
    />
  );
}

/** The same for a row: its shown value, a report key by its display name. */
export function canvasValueText(
  field: CanvasBoundField,
  row: DatasetRow,
  locale: Locale,
  visual: VisualizationV2,
): string | undefined {
  return canvasCellText(
    field,
    canvasShownValue(field, row),
    locale,
    visual,
    row,
  );
}

/**
 * Display labels and leading icons for category rows, matching the analysis
 * pages (favicons, flags, browser/OS logos, channel and device icons). Keys
 * and filter values stay raw; only presentation changes.
 */
export function presentCategory(
  display: CanvasValueDisplay,
  raw: string,
  locale: Locale,
  messages: AppMessages,
): CategoryPresentation {
  const value = raw.trim();
  const unknown = messages.common.unknown;
  switch (display) {
    case "path":
      return {
        label: value ? decodeUrlDisplayValue(value) : unknown,
        icon: null,
        mono: true,
      };
    case "mono":
      return { label: value || unknown, icon: null, mono: true };
    case "event":
      return {
        label: parseEventKey(value)?.name ?? (value || unknown),
        icon: null,
        mono: true,
      };
    case "domain": {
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
    case "link":
      return DIRECT_VALUES.has(value)
        ? {
            label: messages.overview.direct,
            icon: <TrafficChannelIcon channel="direct" />,
            mono: false,
          }
        : {
            // Only what is usual goes without saying.
            label: decodeUrlDisplayValue(value).replace(/^https:\/\//i, ""),
            icon: <DomainOrUrlIcon label={value} unknownLabel={unknown} />,
            mono: true,
          };
    case "channel": {
      const channel = TRAFFIC_CHANNEL_IDS.includes(value as TrafficChannelId)
        ? (value as TrafficChannelId)
        : "other";
      return {
        label: messages.overview.channelLabels[channel],
        icon: <TrafficChannelIcon channel={channel} />,
        mono: false,
      };
    }
    case "browser":
      return {
        label: value || unknown,
        icon: value ? (
          <TechnologyIcon name={resolveBrowserLogoIconName(value)} />
        ) : null,
        mono: false,
      };
    case "os":
      return {
        label: value || unknown,
        icon: value ? (
          <TechnologyIcon name={resolveOsLogoIconName(value)} />
        ) : null,
        mono: false,
      };
    case "device": {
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
    case "language": {
      // Keep distinct browser locales separate even when they share a language name.
      const { label, code } = resolveLanguageLabel(value, locale, unknown);
      const tag = value.trim().replaceAll("_", "-");
      return {
        label: code && tag.toLowerCase() !== code ? `${label} (${tag})` : label,
        icon: null,
        mono: false,
      };
    }
    case "country": {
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
    case "continent":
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
    case "region": {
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
    case "city": {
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
    case "timezone":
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
    case "plain":
      return { label: raw, icon: null, mono: false };
  }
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

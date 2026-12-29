import { memo } from "react";
import { FlagIcon } from "@insightflare/product-ui/flag-icon";
import {
  BROWSER_MONOCHROME_ICON_KEYS,
  OS_MONOCHROME_ICON_KEYS,
  resolveBrowserIconKey,
  resolveBrowserIconUrl,
  resolveOsIconKey,
  resolveOsIconUrl,
  UNKNOWN_ICON_KEY,
} from "@insightflare/product-ui/icons";
import { DomainOrUrlIcon } from "@insightflare/product-ui/site-icon";
export { DomainOrUrlIcon } from "@insightflare/product-ui/site-icon";

import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  sanitizeHostname,
  sitePageUrl,
  toAbsoluteHttpsUrl,
} from "./overview-url";
import { type PageCardTab } from "./types";
const BROWSER_ICON_PREFIX = "browser:";
const OS_ICON_PREFIX = "os:";
export function resolveBrowserLogoIconName(value: string): string | null {
  return value.trim()
    ? BROWSER_ICON_PREFIX + resolveBrowserIconKey(value)
    : null;
}
export function resolveOsLogoIconName(value: string): string | null {
  return value.trim() ? OS_ICON_PREFIX + resolveOsIconKey(value) : null;
}
export function resolveTechnologyIconSource(iconName: string) {
  if (iconName.startsWith(BROWSER_ICON_PREFIX)) {
    const key = iconName.slice(BROWSER_ICON_PREFIX.length);
    return {
      src: resolveBrowserIconUrl(key),
      fallbackSrc: resolveBrowserIconUrl(UNKNOWN_ICON_KEY),
      invertInDark: BROWSER_MONOCHROME_ICON_KEYS.has(key),
    };
  }
  if (iconName.startsWith(OS_ICON_PREFIX)) {
    const key = iconName.slice(OS_ICON_PREFIX.length);
    return {
      src: resolveOsIconUrl(key),
      fallbackSrc: resolveOsIconUrl(UNKNOWN_ICON_KEY),
      invertInDark: OS_MONOCHROME_ICON_KEYS.has(key),
    };
  }
  return null;
}
export const LabelWithLeadingIcon = memo(function LabelWithLeadingIcon({
  label,
  iconName,
}: {
  label: string;
  iconName?: string | null;
}) {
  if (!iconName) {
    return <span className="break-words">{label}</span>;
  }

  const isFlag = iconName.startsWith("flagpack:");
  const technologyIcon = resolveTechnologyIconSource(iconName);

  return (
    <span className="relative inline-block max-w-full break-words pl-6">
      <span className="pointer-events-none absolute inset-y-0 left-0 inline-flex w-4 items-center justify-center">
        <span className="inline-flex size-4 items-center justify-center">
          {isFlag ? (
            <FlagIcon
              icon={iconName}
              style={{
                width: 16,
                height: 12,
              }}
              className="block shrink-0"
            />
          ) : technologyIcon ? (
            <img
              key={technologyIcon.src}
              src={technologyIcon.src}
              alt=""
              width={16}
              height={16}
              data-adaptive-icon-inversion={
                technologyIcon.invertInDark || undefined
              }
              className={`block h-4 w-4 shrink-0 object-contain ${technologyIcon.invertInDark ? "dark:invert" : ""}`}
              loading="lazy"
              decoding="async"
              onError={(event) => {
                const target = event.currentTarget;
                if (target.dataset.fallbackApplied === "true") return;
                target.dataset.fallbackApplied = "true";
                target.src = technologyIcon.fallbackSrc;
              }}
            />
          ) : null}
        </span>
      </span>
      <span className="break-words">{label}</span>
    </span>
  );
});
export function normalizeDimensionLabel(
  value: string,
  unknownLabel: string,
  options?: { screenSize?: boolean },
): string {
  const normalized = value.trim();
  if (!normalized) return unknownLabel;
  if (options?.screenSize && (normalized === "0x0" || normalized === "0X0")) {
    return unknownLabel;
  }
  return normalized;
}
const timezoneNameFormatterCache = new Map<string, Intl.DateTimeFormat>();
const timezonePartsFormatterCache = new Map<string, Intl.DateTimeFormat>();
function getTimezoneNameFormatter(
  locale: Locale,
  timeZone: string,
): Intl.DateTimeFormat | null {
  const cacheKey = `${locale}::${timeZone}`;
  const cached = timezoneNameFormatterCache.get(cacheKey);
  if (cached) return cached;

  try {
    const formatter = new Intl.DateTimeFormat(intlLocale(locale), {
      timeZone,
      timeZoneName: "long",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    timezoneNameFormatterCache.set(cacheKey, formatter);
    return formatter;
  } catch {
    return null;
  }
}
function getTimezonePartsFormatter(
  timeZone: string,
): Intl.DateTimeFormat | null {
  const cached = timezonePartsFormatterCache.get(timeZone);
  if (cached) return cached;

  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    timezonePartsFormatterCache.set(timeZone, formatter);
    return formatter;
  } catch {
    return null;
  }
}
function resolveTimezoneOffsetMinutes(
  timeZone: string,
  timestampMs: number,
): number | null {
  const formatter = getTimezonePartsFormatter(timeZone);
  if (!formatter) return null;

  const date = new Date(timestampMs);
  if (!Number.isFinite(date.getTime())) return null;

  const parts = formatter.formatToParts(date);
  let year = NaN;
  let month = NaN;
  let day = NaN;
  let hour = NaN;
  let minute = NaN;
  let second = NaN;

  for (const part of parts) {
    const value = Number(part.value);
    if (!Number.isFinite(value)) continue;
    if (part.type === "year") year = value;
    else if (part.type === "month") month = value;
    else if (part.type === "day") day = value;
    else if (part.type === "hour") hour = value;
    else if (part.type === "minute") minute = value;
    else if (part.type === "second") second = value;
  }

  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    !Number.isFinite(second)
  ) {
    return null;
  }

  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return Math.round((asUtc - timestampMs) / 60000);
}
function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const hours = Math.floor(absolute / 60)
    .toString()
    .padStart(2, "0");
  const minutes = (absolute % 60).toString().padStart(2, "0");
  return `UTC${sign}${hours}:${minutes}`;
}
function formatLocalTimeDeltaLabel(
  deltaMinutes: number,
  template: string,
): string {
  const sign = deltaMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(deltaMinutes);
  const hours = Math.floor(absolute / 60)
    .toString()
    .padStart(2, "0");
  const minutes = (absolute % 60).toString().padStart(2, "0");
  const delta = `${sign}${hours}:${minutes}`;
  return formatI18nTemplate(template, { delta });
}
export function resolveTimezoneDisplayLabel(params: {
  value: string;
  locale: Locale;
  unknownLabel: string;
  timestampMs: number;
  timezoneDeltaVsLocal: string;
}): string {
  const normalized = normalizeDimensionLabel(params.value, params.unknownLabel);
  if (normalized === params.unknownLabel) return normalized;

  const baseTimestamp =
    Number.isFinite(params.timestampMs) && params.timestampMs > 0
      ? params.timestampMs
      : Date.now();
  const date = new Date(baseTimestamp);
  if (!Number.isFinite(date.getTime())) return normalized;

  const nameFormatter = getTimezoneNameFormatter(params.locale, normalized);
  const localizedName =
    nameFormatter
      ?.formatToParts(date)
      .find((part) => part.type === "timeZoneName")
      ?.value.trim() || null;
  const offsetMinutes = resolveTimezoneOffsetMinutes(
    normalized,
    date.getTime(),
  );

  if (!localizedName && offsetMinutes === null) return normalized;
  if (offsetMinutes !== null) {
    const localOffsetMinutes = -date.getTimezoneOffset();
    const localDelta = offsetMinutes - localOffsetMinutes;
    const prefix = localizedName || normalized;
    return `${prefix} (${formatUtcOffset(offsetMinutes)}, ${formatLocalTimeDeltaLabel(localDelta, params.timezoneDeltaVsLocal)})`;
  }
  if (localizedName) return localizedName;
  return normalized;
}
export const LabelWithOptionalIcon = memo(function LabelWithOptionalIcon({
  label,
  showIcon,
  unknownLabel,
}: {
  label: string;
  showIcon: boolean;
  unknownLabel: string;
}) {
  if (!showIcon) {
    return <span className="break-words">{label}</span>;
  }

  return (
    <span className="relative inline-block max-w-full break-words pl-6">
      <span className="pointer-events-none absolute inset-y-0 left-0 inline-flex w-4 items-center">
        <DomainOrUrlIcon label={label} unknownLabel={unknownLabel} />
      </span>
      <span className="break-words">{label}</span>
    </span>
  );
});
export function resolvePageCardTargetUrl(params: {
  tab: PageCardTab;
  value: string;
  unknownLabel: string;
  fallbackHostname: string;
}): string | null {
  const { tab, value, unknownLabel, fallbackHostname } = params;
  const raw = value.trim();
  if (raw.length === 0 || raw === unknownLabel) {
    return null;
  }

  if (tab === "hostname") {
    return toAbsoluteHttpsUrl(raw);
  }

  if (tab === "path" || tab === "entry" || tab === "exit") {
    // Paths come from visitors. Only a rooted one is a page of the site, and
    // none may name the host to open.
    const host = sanitizeHostname(fallbackHostname);
    if (host.length === 0 || !raw.startsWith("/")) return null;
    try {
      return sitePageUrl(host, raw).toString();
    } catch {
      return null;
    }
  }

  return null;
}

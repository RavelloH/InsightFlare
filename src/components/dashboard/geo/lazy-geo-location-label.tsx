import { type MutableRefObject, useEffect, useRef, useState } from "react";
import { FlagIcon } from "@insightflare/product-ui/flag-icon";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { BreadcrumbItem, BreadcrumbPage } from "@insightflare/ui/breadcrumb";

import {
  type GeoStateTranslationBundle,
  type GeoStateTranslationResolution,
  isGeoLabelCountryMatch,
  isGeoRegionCountryMatch,
  isSameGeoLabel,
  resolveGeoStateTranslation,
  resolveGeoTranslationApiLocale,
  resolveLocalizedCityName,
} from "@/lib/dashboard/geo-translation";
import { resolveCountryFlagCode } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
type VisibilitySubscription = () => void;
interface VisibilityObserverPool {
  observer: IntersectionObserver;
  targets: Map<Element, Set<VisibilitySubscription>>;
}

const visibilityObserverPools = new Map<string, VisibilityObserverPool>();

function observeVisibilityOnce(
  target: Element,
  rootMargin: string,
  onVisible: VisibilitySubscription,
): () => void {
  let pool = visibilityObserverPools.get(rootMargin);
  if (!pool) {
    const targets = new Map<Element, Set<VisibilitySubscription>>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting && entry.intersectionRatio <= 0) continue;
          const subscriptions = targets.get(entry.target);
          if (!subscriptions) continue;
          for (const callback of [...subscriptions]) callback();
        }
      },
      { root: null, rootMargin, threshold: 0.01 },
    );
    pool = { observer, targets };
    visibilityObserverPools.set(rootMargin, pool);
  }
  const { observer, targets } = pool;
  let subscriptions = targets.get(target);
  if (!subscriptions) {
    subscriptions = new Set();
    targets.set(target, subscriptions);
  }

  const unsubscribe = () => {
    if (!subscriptions.delete(activate)) return;
    if (subscriptions.size === 0) {
      targets.delete(target);
      observer.unobserve(target);
    }
    if (targets.size === 0) {
      observer.disconnect();
      if (visibilityObserverPools.get(rootMargin) === pool) {
        visibilityObserverPools.delete(rootMargin);
      }
    }
  };
  const activate = () => {
    unsubscribe();
    onVisible();
  };

  subscriptions.add(activate);
  if (subscriptions.size === 1) observer.observe(target);
  return unsubscribe;
}

export function useInViewOnce<TElement extends Element = HTMLSpanElement>(
  rootMargin = "0px",
): {
  ref: MutableRefObject<TElement | null>;
  isInView: boolean;
} {
  const ref = useRef<TElement | null>(null);
  const [isInView, setIsInView] = useState(false);

  useEffect(() => {
    if (isInView) return;
    const target = ref.current;
    if (!target) return;

    if (typeof IntersectionObserver === "undefined") {
      setIsInView(true);
      return;
    }

    return observeVisibilityOnce(target, rootMargin, () => setIsInView(true));
  }, [isInView, rootMargin]);

  return { ref, isInView };
}
export function useGeoStateTranslationResolution({
  locale,
  countryCode,
  stateCode,
  countryLabel = "",
  regionLabel = "",
  localityLabel = "",
  enabled,
}: {
  locale: Locale;
  countryCode: string;
  stateCode: string;
  countryLabel?: string;
  regionLabel?: string;
  localityLabel?: string;
  enabled: boolean;
}): GeoStateTranslationResolution | null {
  const [resolution, setResolution] =
    useState<GeoStateTranslationResolution | null>(null);

  useEffect(() => {
    if (!enabled) {
      setResolution(null);
      return;
    }

    const apiLocale = resolveGeoTranslationApiLocale(locale);
    if (!apiLocale) {
      setResolution(null);
      return;
    }

    const normalizedCountry = countryCode.trim().toUpperCase();
    const normalizedState = stateCode.trim().toUpperCase();
    const normalizedRegionLabel = regionLabel.trim();
    const normalizedLocalityLabel = localityLabel.trim();
    if (
      !normalizedCountry ||
      (!normalizedState && !normalizedRegionLabel && !normalizedLocalityLabel)
    ) {
      setResolution(null);
      return;
    }

    let active = true;
    resolveGeoStateTranslation(apiLocale, normalizedCountry, normalizedState, {
      countryLabel,
      regionLabel: normalizedRegionLabel,
      localityLabel: normalizedLocalityLabel,
    }).then((nextResolution) => {
      if (!active) return;
      setResolution(nextResolution);
    });

    return () => {
      active = false;
    };
  }, [
    countryCode,
    countryLabel,
    enabled,
    locale,
    localityLabel,
    regionLabel,
    stateCode,
  ]);

  return resolution;
}
export function useGeoStateTranslationBundle({
  locale,
  countryCode,
  stateCode,
  countryLabel = "",
  regionLabel = "",
  localityLabel = "",
  enabled,
}: {
  locale: Locale;
  countryCode: string;
  stateCode: string;
  countryLabel?: string;
  regionLabel?: string;
  localityLabel?: string;
  enabled: boolean;
}): GeoStateTranslationBundle | null {
  return (
    useGeoStateTranslationResolution({
      locale,
      countryCode,
      stateCode,
      countryLabel,
      regionLabel,
      localityLabel,
      enabled,
    })?.bundle ?? null
  );
}
interface LazyGeoBreadcrumbBaseProps {
  locale: Locale;
  countryLabel: string;
  countryIconName: string | null;
  regionLabel: string;
  countryCode: string;
  stateCode: string;
  hideRegion: boolean;
}
export function GeoCountryFlag({
  countryCode,
  locale,
  className,
}: {
  countryCode: string;
  locale: Locale;
  className?: string;
}) {
  const flagCode = resolveCountryFlagCode(countryCode, locale);
  if (!flagCode) return null;

  return (
    <FlagIcon
      icon={`flagpack:${flagCode.toLowerCase()}`}
      style={{
        width: 16,
        height: 12,
      }}
      className={className ?? "block shrink-0"}
      aria-hidden="true"
    />
  );
}
export function GeoCountryBreadcrumbItem({
  countryLabel,
  countryIconName,
  countryCode,
  locale,
}: {
  countryLabel: string;
  countryIconName?: string | null;
  countryCode?: string;
  locale?: Locale;
}) {
  return (
    <BreadcrumbItem className="min-w-0">
      <BreadcrumbPage className="inline-flex min-w-0 items-center gap-2">
        {countryIconName ? (
          <FlagIcon
            icon={countryIconName}
            style={{
              width: 16,
              height: 12,
            }}
            className="block shrink-0"
          />
        ) : null}
        {!countryIconName && countryCode && locale ? (
          <GeoCountryFlag countryCode={countryCode} locale={locale} />
        ) : null}
        <span className="truncate leading-5">{countryLabel}</span>
      </BreadcrumbPage>
    </BreadcrumbItem>
  );
}
function GeoCountryInlineItem({
  countryLabel,
  countryIconName,
  countryCode,
  locale,
}: {
  countryLabel: string;
  countryIconName?: string | null;
  countryCode?: string;
  locale?: Locale;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="inline-flex min-w-0 items-center gap-2 font-normal text-foreground">
        {countryIconName ? (
          <FlagIcon
            icon={countryIconName}
            style={{
              width: 16,
              height: 12,
            }}
            className="block shrink-0"
            aria-hidden="true"
          />
        ) : null}
        {!countryIconName && countryCode && locale ? (
          <GeoCountryFlag countryCode={countryCode} locale={locale} />
        ) : null}
        <span className="truncate leading-5">{countryLabel}</span>
      </span>
    </span>
  );
}
export function GeoBreadcrumbSeparator() {
  return (
    <span className="shrink-0 text-muted-foreground" aria-hidden="true">
      {">"}
    </span>
  );
}
export function LazyGeoRegionBreadcrumbLabel({
  locale,
  countryLabel,
  countryIconName,
  regionLabel,
  countryCode,
  stateCode,
  hideRegion,
}: LazyGeoBreadcrumbBaseProps) {
  const { ref: visibilityRef, isInView } = useInViewOnce();
  const translationResolution = useGeoStateTranslationResolution({
    locale,
    countryCode,
    stateCode,
    countryLabel,
    regionLabel,
    enabled: isInView && !hideRegion,
  });
  const translationBundle = translationResolution?.bundle ?? null;
  const shouldHideRegion =
    hideRegion ||
    Boolean(translationResolution?.regionMatchesCountry) ||
    isGeoRegionCountryMatch({
      countryLabel,
      countryPayload: translationResolution?.countryPayload,
      regionLabel,
    });
  const localizedRegionLabel =
    translationBundle?.stateName.trim() || regionLabel;

  return (
    <span ref={visibilityRef} className="block max-w-full">
      <span className="flex flex-nowrap items-center gap-1 text-xs wrap-break-word text-muted-foreground">
        <GeoCountryInlineItem
          countryLabel={countryLabel}
          countryIconName={countryIconName}
        />
        {shouldHideRegion ? null : (
          <span className="inline-flex min-w-0 items-center gap-1">
            <GeoBreadcrumbSeparator />
            <span className="block truncate font-normal leading-5 text-foreground">
              <AutoTransition>{localizedRegionLabel}</AutoTransition>
            </span>
          </span>
        )}
      </span>
    </span>
  );
}
export function LazyGeoCityBreadcrumbLabel({
  locale,
  countryLabel,
  countryIconName,
  regionLabel,
  cityLabel,
  countryCode,
  stateCode,
  cityNameDefault,
  hideRegion,
  hideCity,
}: LazyGeoBreadcrumbBaseProps & {
  cityLabel: string;
  cityNameDefault: string;
  hideCity: boolean;
}) {
  const { ref: visibilityRef, isInView } = useInViewOnce();
  const translationResolution = useGeoStateTranslationResolution({
    locale,
    countryCode,
    stateCode,
    countryLabel,
    regionLabel,
    localityLabel: cityNameDefault,
    enabled: isInView && (!hideRegion || !hideCity),
  });
  const translationBundle = translationResolution?.bundle ?? null;
  const shouldHideRegion =
    hideRegion ||
    Boolean(translationResolution?.regionMatchesCountry) ||
    isGeoRegionCountryMatch({
      countryLabel,
      countryPayload: translationResolution?.countryPayload,
      regionLabel,
    });
  const localizedRegionLabel =
    translationBundle?.stateName.trim() || regionLabel;
  const localizedCityLabel =
    resolveLocalizedCityName(translationBundle, cityNameDefault) || cityLabel;
  const shouldHideCity =
    hideCity ||
    Boolean(translationResolution?.localityMatchesCountry) ||
    isSameGeoLabel(regionLabel, cityNameDefault) ||
    isSameGeoLabel(regionLabel, cityLabel) ||
    (!shouldHideRegion &&
      isSameGeoLabel(localizedRegionLabel, localizedCityLabel)) ||
    (shouldHideRegion &&
      (isSameGeoLabel(countryLabel, localizedCityLabel) ||
        isGeoLabelCountryMatch({
          countryLabel,
          countryPayload: translationResolution?.countryPayload,
          label: cityNameDefault,
        })));

  return (
    <span ref={visibilityRef} className="block max-w-full">
      <span className="flex flex-nowrap items-center gap-1 text-xs wrap-break-word text-muted-foreground">
        <GeoCountryInlineItem
          countryLabel={countryLabel}
          countryIconName={countryIconName}
        />
        <AutoTransition as="span" className="flex gap-1">
          {shouldHideRegion ? null : (
            <span
              className="inline-flex min-w-0 items-center gap-1"
              key={localizedRegionLabel}
            >
              <GeoBreadcrumbSeparator />
              <span className="block truncate font-normal leading-5 text-foreground">
                {localizedRegionLabel}
              </span>
            </span>
          )}
          {shouldHideCity ? null : (
            <span className="inline-flex min-w-0 items-center gap-1">
              <GeoBreadcrumbSeparator />
              <span className="block truncate font-normal leading-5 text-foreground">
                {localizedCityLabel}
              </span>
            </span>
          )}
        </AutoTransition>
      </span>
    </span>
  );
}

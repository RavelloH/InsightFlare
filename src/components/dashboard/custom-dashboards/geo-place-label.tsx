import { FlagIcon } from "@insightflare/product-ui/flag-icon";

import {
  useGeoStateTranslationResolution,
  useInViewOnce,
} from "@/components/dashboard/geo/lazy-geo-location-label";
import { resolveLocalizedCityName } from "@/lib/dashboard/geo-translation";
import type { Locale } from "@/lib/i18n/config";

interface GeoPlaceLabelProps {
  readonly locale: Locale;
  readonly countryLabel: string;
  readonly countryIconName: string | null;
  readonly countryCode: string;
  readonly stateCode: string;
  readonly regionLabel: string;
  readonly hideRegion: boolean;
  /** Set for cities; regions leave these out. */
  readonly cityLabel?: string;
  readonly cityNameDefault?: string;
  readonly hideCity?: boolean;
}

/**
 * A region or city as one short line in a dashboard card's list: the
 * country's flag and the place's own name, translated once the row scrolls
 * into view. A card column is too narrow for the analysis pages' full
 * "country > region > city" breadcrumb, so the country rides on the flag and
 * the full path stays in the row's tooltip.
 */
export function GeoPlaceLabel({
  locale,
  countryLabel,
  countryIconName,
  countryCode,
  stateCode,
  regionLabel,
  hideRegion,
  cityLabel,
  cityNameDefault,
  hideCity = true,
}: GeoPlaceLabelProps) {
  const isCity = cityLabel !== undefined || cityNameDefault !== undefined;
  const { ref, isInView } = useInViewOnce();
  const resolution = useGeoStateTranslationResolution({
    locale,
    countryCode,
    stateCode,
    countryLabel,
    regionLabel,
    localityLabel: cityNameDefault ?? "",
    enabled: isInView && (!hideRegion || (isCity && !hideCity)),
  });
  const bundle = resolution?.bundle ?? null;

  const regionName =
    hideRegion || resolution?.regionMatchesCountry
      ? ""
      : bundle?.stateName.trim() || regionLabel;
  const cityName =
    isCity && !hideCity && !resolution?.localityMatchesCountry
      ? resolveLocalizedCityName(bundle, cityNameDefault ?? "") ||
        cityLabel ||
        ""
      : "";
  const name = cityName || regionName || countryLabel;

  return (
    <span ref={ref} className="flex min-w-0 items-center gap-2">
      {countryIconName ? (
        <FlagIcon
          icon={countryIconName}
          style={{ width: 16, height: 12 }}
          className="block shrink-0"
          aria-hidden="true"
        />
      ) : null}
      <span className="truncate leading-5">{name}</span>
    </span>
  );
}

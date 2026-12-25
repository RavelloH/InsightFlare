import type { Locale } from "@/lib/i18n/config";

import {
  isSameGeoLabel,
  resolveGeoStateTranslation,
  resolveGeoTranslationApiLocale,
  resolveLocalizedCityName,
} from "./geo-translation";

/** A region or city as the lists show it, before its name is translated. */
export interface PlaceParts {
  countryLabel: string;
  countryCode: string;
  stateCode: string;
  regionLabel: string;
  hideRegion: boolean;
  cityLabel?: string;
  cityNameDefault?: string;
  hideCity?: boolean;
}

const TRANSLATION_WAIT_MS = 1_500;

/**
 * "Shanghai (China)" in the reader's language, for sentences. Lists load the
 * same translations, so they are usually there already. A slow one is not
 * waited for, and the untranslated name is used.
 */
export async function localizedPlaceLabel(
  locale: Locale,
  place: PlaceParts,
  unknownLabel: string,
): Promise<string> {
  const { countryLabel, regionLabel, cityLabel = "" } = place;
  const cityNameDefault = place.cityNameDefault ?? cityLabel;
  const showCity = Boolean(cityLabel) && !place.hideCity;
  const apiLocale = resolveGeoTranslationApiLocale(locale);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const translation =
    apiLocale && (showCity || !place.hideRegion)
      ? await Promise.race([
          resolveGeoStateTranslation(
            apiLocale,
            place.countryCode,
            place.stateCode,
            { countryLabel, regionLabel, localityLabel: cityNameDefault },
          ).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), TRANSLATION_WAIT_MS);
          }),
        ]).finally(() => clearTimeout(timer))
      : null;
  const region = translation?.bundle?.stateName.trim() || regionLabel;
  const city =
    resolveLocalizedCityName(translation?.bundle ?? null, cityNameDefault) ||
    cityLabel;
  // The lists show only the country for these, which would read as its total.
  const isUnknown =
    place.cityLabel === undefined
      ? place.hideRegion
      : cityLabel === "" || cityLabel === unknownLabel;
  const names = [
    ...(isUnknown ? [unknownLabel] : []),
    ...(showCity && !translation?.localityMatchesCountry ? [city] : []),
    ...(place.hideRegion || translation?.regionMatchesCountry ? [] : [region]),
    countryLabel,
  ].filter(
    (name, index, all) =>
      name !== "" &&
      all.findIndex((other) => isSameGeoLabel(other, name)) === index,
  );
  const [first = countryLabel, ...rest] = names;
  return rest.length > 0 ? `${first} (${rest.join(", ")})` : first;
}

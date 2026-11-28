import type { DataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormatWithOneDecimal,
} from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

export function formatDefinitionValue(
  locale: Locale,
  definition: DataDefinition | undefined,
  value: number,
): string {
  switch (definition?.unit) {
    case "ratio":
      return percentFormatWithOneDecimal(locale, value);
    case "duration-ms":
      return durationFormat(locale, value);
    case "latency-ms":
      return value < 1000
        ? `${numberFormat(locale, Math.round(value))} ms`
        : `${new Intl.NumberFormat(intlLocale(locale), {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          }).format(value / 1000)} s`;
    case "decimal":
      return new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: 2,
      }).format(value);
    default:
      return numberFormat(locale, Math.round(value));
  }
}

export function definitionLabel(
  definitions: Record<string, string>,
  definitionId: string,
): string {
  return definitions[definitionId] ?? definitionId;
}

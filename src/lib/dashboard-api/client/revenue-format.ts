/**
 * Exact display of an integer minor-unit amount string. Never converts to a
 * JS Number: the decimal point is placed by the currency exponent and the
 * integer part is grouped through BigInt, so large sums keep every digit.
 */
export function formatMinorAmount(
  minor: string,
  exponent: number | null,
  locale: string,
): string {
  if (!/^-?(?:0|[1-9][0-9]*)$/.test(minor)) return minor;
  const negative = minor.startsWith("-");
  const digits = negative ? minor.slice(1) : minor;
  const scale = exponent ?? 0;
  const padded = digits.padStart(scale + 1, "0");
  const integer = padded.slice(0, padded.length - scale);
  const fraction = scale > 0 ? padded.slice(padded.length - scale) : "";
  const grouped = BigInt(integer).toLocaleString(locale);
  const decimal =
    new Intl.NumberFormat(locale)
      .formatToParts(1.5)
      .find((part) => part.type === "decimal")?.value ?? ".";
  return `${negative ? "-" : ""}${grouped}${fraction ? decimal + fraction : ""}`;
}

/** A ratio such as 0.4997 as a percentage with up to two decimals. */
export function formatRatio(value: number | null, locale: string): string {
  if (value === null) return "—";
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 2,
  }).format(value);
}

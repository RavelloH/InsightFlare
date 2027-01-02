/** The member states. Their territories with a code of their own, such as RE,
 * count by the flag that comes with the location. */
export const EU_COUNTRIES: ReadonlySet<string> = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(
    " ",
  ),
);

// Two letters that name no country: what ISO 3166 leaves to users, such as XX
// for an unknown place (but XK is Kosovo), and regions of location databases.
const NO_COUNTRY = /^(?:AA|AP|EU|Q[M-Z]|X[A-JL-Z]|ZZ)$/;

export type EuPresence = "eu" | "outside" | "unknown";

/** Cloudflare sends "1" for the EU, and false or nothing for elsewhere. */
export function isEuFlag(flag: unknown): boolean {
  return flag === true || flag === 1 || flag === "1" || flag === "true";
}

/**
 * Where a visitor is, by what is known about the address. Only a real country
 * says that someone is outside the EU: a missing flag alone also means that
 * there is no location at all, as in the self-hosted version.
 */
export function euPresence(cf: unknown): EuPresence {
  const { country, isEUCountry } = (cf ?? {}) as Record<string, unknown>;
  if (isEuFlag(isEUCountry)) return "eu";
  const code = typeof country === "string" ? country.trim().toUpperCase() : "";
  if (EU_COUNTRIES.has(code)) return "eu";
  return /^[A-Z]{2}$/.test(code) && !NO_COUNTRY.test(code)
    ? "outside"
    : "unknown";
}

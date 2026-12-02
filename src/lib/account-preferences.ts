import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import {
  type DisplayPreferences,
  isColorVisionPreference,
  isContrastPreference,
} from "@/lib/display-preferences";
import { isValidLocale, type Locale } from "@/lib/i18n/config";

export interface AccountPreferences extends Partial<DisplayPreferences> {
  timeZone: string;
  preferredLocale: "" | Locale;
}

export type AccountPreferencesPatch = Partial<AccountPreferences>;

export function readAccountPreferences(
  value: unknown,
  legacy: { timeZone?: string | null; preferredLocale?: string | null } = {},
): AccountPreferences {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  const record =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const zone =
    typeof record.timeZone === "string" ? record.timeZone : legacy.timeZone;
  const locale =
    typeof record.preferredLocale === "string"
      ? record.preferredLocale
      : legacy.preferredLocale;
  return {
    ...(isContrastPreference(record.contrastPreference)
      ? { contrastPreference: record.contrastPreference }
      : {}),
    ...(isColorVisionPreference(record.colorVisionPreference)
      ? { colorVisionPreference: record.colorVisionPreference }
      : {}),
    ...(typeof record.adaptiveIconInversion === "boolean"
      ? { adaptiveIconInversion: record.adaptiveIconInversion }
      : {}),
    timeZone: normalizeTimeZone(zone),
    preferredLocale: isValidLocale(locale) ? locale : "",
  };
}

export function parseAccountPreferencesPatch(
  value: unknown,
): { ok: true; patch: AccountPreferencesPatch } | { ok: false; error: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return { ok: false, error: "Invalid account preferences" };
  const record = value as Record<string, unknown>;
  const patch: AccountPreferencesPatch = {};
  for (const [key, raw] of Object.entries(record)) {
    if (key === "timeZone") {
      if (typeof raw !== "string")
        return { ok: false, error: "Invalid timezone" };
      const normalized = normalizeTimeZone(raw);
      if (raw.trim() && !normalized)
        return { ok: false, error: "Invalid timezone" };
      patch.timeZone = normalized;
    } else if (key === "preferredLocale") {
      if (typeof raw !== "string")
        return { ok: false, error: "Invalid preferred locale" };
      const locale = raw.trim();
      if (locale !== "" && !isValidLocale(locale))
        return { ok: false, error: "Invalid preferred locale" };
      patch.preferredLocale = locale;
    } else if (key === "contrastPreference") {
      if (!isContrastPreference(raw))
        return { ok: false, error: "Invalid contrast preference" };
      patch.contrastPreference = raw;
    } else if (key === "colorVisionPreference") {
      if (!isColorVisionPreference(raw))
        return { ok: false, error: "Invalid color vision preference" };
      patch.colorVisionPreference = raw;
    } else if (key === "adaptiveIconInversion") {
      if (typeof raw !== "boolean")
        return {
          ok: false,
          error: "Invalid adaptive icon inversion preference",
        };
      patch.adaptiveIconInversion = raw;
    } else {
      return { ok: false, error: "Unknown account preference" };
    }
  }
  return { ok: true, patch };
}

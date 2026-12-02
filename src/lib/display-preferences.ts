export type ContrastPreference = "system" | "standard" | "high";
export type ColorVisionPreference = "standard" | "accessible";

export interface DisplayPreferences {
  contrastPreference: ContrastPreference;
  colorVisionPreference: ColorVisionPreference;
  adaptiveIconInversion: boolean;
}

export function isContrastPreference(
  value: unknown,
): value is ContrastPreference {
  return value === "system" || value === "standard" || value === "high";
}

export function isColorVisionPreference(
  value: unknown,
): value is ColorVisionPreference {
  return value === "standard" || value === "accessible";
}

export function normalizeDisplayPreferences(
  value?: {
    contrastPreference?: unknown;
    colorVisionPreference?: unknown;
    adaptiveIconInversion?: unknown;
  } | null,
): DisplayPreferences {
  return {
    contrastPreference: isContrastPreference(value?.contrastPreference)
      ? value.contrastPreference
      : "system",
    colorVisionPreference: isColorVisionPreference(value?.colorVisionPreference)
      ? value.colorVisionPreference
      : "standard",
    adaptiveIconInversion: value?.adaptiveIconInversion !== false,
  };
}

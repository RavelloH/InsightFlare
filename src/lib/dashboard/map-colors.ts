import type { ColorVisionPreference } from "@/lib/display-preferences";

export type MapColor = [number, number, number];
export const MAP_ACCENT_RGB: MapColor = [34, 197, 154];
export const MAP_BLOCKED_RGB: MapColor = [239, 68, 68];
const ACCESSIBLE_ACCENT: MapColor = [61, 155, 212];
const ACCESSIBLE_BLOCKED: MapColor = [213, 94, 0];

export function resolveMapColor(
  color: MapColor,
  mode: ColorVisionPreference,
): MapColor {
  if (mode !== "accessible") return color;
  if (color.every((channel, index) => channel === MAP_ACCENT_RGB[index]))
    return ACCESSIBLE_ACCENT;
  if (color.every((channel, index) => channel === MAP_BLOCKED_RGB[index]))
    return ACCESSIBLE_BLOCKED;
  return color;
}

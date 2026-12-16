/** Native visual scales. These never replace the authoritative typed field values. */
export type CanvasScaleKind =
  | "linear"
  | "log"
  | "symlog"
  | "sqrt"
  | "time"
  | "band"
  | "point"
  | "ordinal"
  | "threshold"
  | "quantize"
  | "quantile";

export interface CanvasVisualScale {
  readonly type: CanvasScaleKind;
  readonly domain?: { readonly min: number; readonly max: number };
}

export function isCanvasSpatialScale(type: CanvasScaleKind): boolean {
  return !["threshold", "quantize", "quantile"].includes(type);
}

export function projectCanvasCoordinate(
  type: CanvasScaleKind | undefined,
  original: number,
): number | null {
  if (!Number.isFinite(original)) return null;
  switch (type) {
    case "log":
      return original > 0 ? Math.log10(original) : null;
    case "symlog":
      return Math.sign(original) * Math.log1p(Math.abs(original));
    case "sqrt":
      return Math.sign(original) * Math.sqrt(Math.abs(original));
    default:
      return original;
  }
}

export function unprojectCanvasCoordinate(
  type: CanvasScaleKind | undefined,
  coordinate: number,
): number | null {
  const raw =
    type === "log"
      ? 10 ** coordinate
      : type === "symlog"
        ? Math.sign(coordinate) * Math.expm1(Math.abs(coordinate))
        : type === "sqrt"
          ? Math.sign(coordinate) * coordinate ** 2
          : coordinate;
  return Number.isFinite(raw) ? raw : null;
}

function bound(value: number, sorted: readonly number[], upper: boolean) {
  let low = 0,
    high = sorted.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2),
      at = sorted[mid]!;
    if (at < value || (upper && at === value)) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Fraction for native color/area encodings. Quantile requires a complete finite observed population. */
export function canvasEncodingScale(
  scale: CanvasVisualScale | undefined,
  values: readonly number[],
  complete: boolean,
): ((value: number) => number | null) | null {
  const type = scale?.type ?? "linear";
  if (["band", "point", "ordinal", "time"].includes(type)) return null;
  if (!values.length || values.some((v) => !Number.isFinite(v))) return null;
  if (type === "quantile") {
    if (!complete || scale?.domain || values.length > 1000) return null;
    const ordered = [...values].sort((a, b) => a - b);
    return (value) => {
      if (
        !Number.isFinite(value) ||
        value < ordered[0]! ||
        value > ordered.at(-1)!
      )
        return null;
      const lo = bound(value, ordered, false),
        hi = bound(value, ordered, true);
      if (lo === hi) return null;
      const rank =
        ordered.length === 1 ? 0.5 : (lo + hi - 1) / 2 / (ordered.length - 1);
      return Math.min(4, Math.floor(rank * 5)) / 4;
    };
  }
  let lo = Infinity,
    hi = -Infinity;
  for (const v of values) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  if (type === "log" && lo <= 0) return null;
  if (type === "threshold" && !scale?.domain) return null;
  if (scale?.domain) {
    lo = scale.domain.min;
    hi = scale.domain.max;
  }
  const start = projectCanvasCoordinate(type, lo),
    end = projectCanvasCoordinate(type, hi);
  if (start === null || end === null || end < start) return null;
  return (value) => {
    if (!Number.isFinite(value)) return null;
    if (type === "threshold") return value < lo ? 0 : value >= hi ? 1 : 0.5;
    const position = projectCanvasCoordinate(type, value);
    if (position === null) return null;
    if (end === start) return 0.5;
    const frac = Math.min(1, Math.max(0, (position - start) / (end - start)));
    return type === "quantize" ? Math.min(4, Math.floor(frac * 5)) / 4 : frac;
  };
}

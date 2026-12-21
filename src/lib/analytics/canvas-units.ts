import { calculateArithmetic, finiteNumber } from "./calculation";

export type CanvasNumeric =
  | { readonly kind: "float"; readonly value: number }
  | {
      readonly kind: "exact";
      readonly coefficient: bigint;
      readonly scale: number;
    };

export type CanvasNumericError =
  "domain" | "precision" | "incompatible_units" | "non_finite";
export type CanvasNumericResult<T = CanvasNumeric> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CanvasNumericError };

export interface CanvasUnit {
  readonly id: string;
  readonly dimension: string;
  readonly numerator: bigint;
  readonly denominator: bigint;
}

const MAX_SCALE = 18;
const MAX_DIGITS = 38;
const MAX_LITERAL_CHARS = MAX_DIGITS + MAX_SCALE + 2;
const exactPattern = /^(-?)(\d+)(?:\.(\d+))?$/;
const power10 = (exponent: number) => 10n ** BigInt(exponent);
const ok = <T>(value: T): CanvasNumericResult<T> => ({ ok: true, value });
const failed = (error: CanvasNumericError) => ({ ok: false, error }) as const;
const abs = (value: bigint) => (value < 0n ? -value : value);
const digitCount = (value: bigint) => abs(value).toString().length;

function exact(coefficient: bigint, scale: number): CanvasNumericResult {
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale--;
  }
  if (scale > MAX_SCALE || digitCount(coefficient) > MAX_DIGITS) {
    return failed("precision");
  }
  return ok({ kind: "exact", coefficient, scale });
}

function float(value: number | null): CanvasNumericResult {
  return finiteNumber(value) === null
    ? failed("non_finite")
    : ok({ kind: "float", value: value as number });
}

/** Text numerics are parsed in base ten; never route them through Number. */
export function parseCanvasNumeric(
  value: number | string,
): CanvasNumericResult {
  if (typeof value === "number") {
    return Number.isInteger(value) && !Number.isSafeInteger(value)
      ? failed("precision")
      : float(value);
  }
  if (value.length > MAX_LITERAL_CHARS) return failed("precision");
  const match = exactPattern.exec(value);
  if (!match) return failed("precision");
  const [, sign, whole, fraction = ""] = match;
  return exact(
    BigInt((sign ?? "") + (whole ?? "") + fraction),
    fraction.length,
  );
}

export function canvasNumericValue(value: CanvasNumeric): number | string {
  if (value.kind === "float") return value.value;
  const digits = abs(value.coefficient)
    .toString()
    .padStart(value.scale + 1, "0");
  const sign = value.coefficient < 0n ? "-" : "";
  if (!value.scale) return sign + digits;
  return (
    sign + digits.slice(0, -value.scale) + "." + digits.slice(-value.scale)
  );
}

const MAX_CANVAS_SAFE_INT = BigInt(Number.MAX_SAFE_INTEGER);

/** Representation-only cast. Text must already be canonical base ten. */
export function parseCanonicalCanvasIntegerText(text: string): number | null {
  if (text.length > 17) return null;
  const parsed = parseCanvasNumeric(text);
  if (
    !parsed.ok ||
    parsed.value.kind !== "exact" ||
    parsed.value.scale !== 0 ||
    parsed.value.coefficient < -MAX_CANVAS_SAFE_INT ||
    parsed.value.coefficient > MAX_CANVAS_SAFE_INT ||
    canvasNumericValue(parsed.value) !== text
  )
    return null;
  return Number(parsed.value.coefficient);
}

export function formatCanonicalCanvasIntegerText(value: number): string | null {
  return Number.isSafeInteger(value) && !Object.is(value, -0)
    ? BigInt(value).toString()
    : null;
}

export function approximateCanvasNumeric(value: CanvasNumeric): {
  readonly value: number | null;
  readonly approximate: boolean;
} {
  if (value.kind === "float") return { value: value.value, approximate: false };
  const converted = finiteNumber(Number(canvasNumericValue(value)));
  const isSafeInteger = value.scale === 0 && Number.isSafeInteger(converted);
  return { value: converted, approximate: !isSafeInteger };
}

function integerExact(value: CanvasNumeric): CanvasNumericResult {
  if (value.kind === "exact") return ok(value);
  return Number.isSafeInteger(value.value)
    ? exact(BigInt(value.value), 0)
    : failed("precision");
}

export const CANVAS_DIMENSIONLESS: CanvasUnit = {
  id: "unitless",
  dimension: "dimensionless",
  numerator: 1n,
  denominator: 1n,
};

const unit = (
  id: string,
  dimension: string,
  numerator = 1n,
  denominator = 1n,
): CanvasUnit => ({ id, dimension, numerator, denominator });

const durations = {
  ns: unit("ns", "duration", 1n, 1_000_000n),
  us: unit("us", "duration", 1n, 1_000n),
  ms: unit("ms", "duration"),
  s: unit("s", "duration", 1_000n),
  min: unit("min", "duration", 60_000n),
  h: unit("h", "duration", 3_600_000n),
};
const sizes = {
  B: 1n,
  kB: 1_000n,
  MB: 1_000_000n,
  GB: 1_000_000_000n,
  TB: 1_000_000_000_000n,
  KiB: 1_024n,
  MiB: 1_048_576n,
  GiB: 1_073_741_824n,
  TiB: 1_099_511_627_776n,
};

export function resolveCanvasUnit(id: string | null): CanvasUnit | null {
  if (id === null || id === "" || id === "number" || id === "unitless") {
    return CANVAS_DIMENSIONLESS;
  }
  if (id === "ratio" || id === "fraction" || id === "1")
    return unit("ratio", "dimensionless");
  if (id === "percent" || id === "%")
    return unit("percent", "dimensionless", 1n, 100n);
  if (id === "instant" || id === "epoch-ms") return unit("instant", "instant");
  const duration = id === "µs" || id === "μs" ? "us" : id;
  if (Object.hasOwn(durations, duration))
    return durations[duration as keyof typeof durations];
  const size = id === "KB" ? "kB" : id;
  if (Object.hasOwn(sizes, size))
    return unit(size, "data-size", sizes[size as keyof typeof sizes]);
  const bytesPerSecond = /^([A-Za-z]+)\/s$/.exec(id)?.[1];
  if (bytesPerSecond) {
    const amount = resolveCanvasUnit(bytesPerSecond);
    if (amount?.dimension === "data-size")
      return unit(id, "data-rate", amount.numerator, amount.denominator);
  }
  const bits = /^(k|K|M|G|T)?(?:bit\/s|bps)$/.exec(id);
  if (bits) {
    const scale = {
      k: 1_000n,
      m: 1_000_000n,
      g: 1_000_000_000n,
      t: 1_000_000_000_000n,
    };
    const prefix = bits[1]?.toLowerCase() as keyof typeof scale | undefined;
    return unit(id, "data-rate", prefix ? scale[prefix] : 1n, 8n);
  }
  const currency = /^(?:(currency|currency-minor):)?([A-Z]{3})$/.exec(id);
  if (currency?.[2]) {
    const code = currency[2];
    if (!Intl.supportedValuesOf("currency").includes(code)) return null;
    const formatter = new Intl.NumberFormat("en", {
      style: "currency",
      currency: code,
    });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 0;
    return unit(
      id,
      "currency:" + code,
      1n,
      currency[1] === "currency-minor" ? power10(digits) : 1n,
    );
  }
  if (/^(?:count|events|visits|users|sessions|visitors)$/.test(id))
    return unit(id, "count");
  if (id === "items" || id === "tokens") return unit(id, id);
  if (/^custom:[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id)) return unit(id, id);
  return null;
}

function divideExact(
  numerator: bigint,
  denominator: bigint,
): CanvasNumericResult {
  if (!denominator) return failed("domain");
  let coefficient = numerator;
  for (let scale = 0; scale <= MAX_SCALE; scale++) {
    if (coefficient % denominator === 0n)
      return exact(coefficient / denominator, scale);
    coefficient *= 10n;
  }
  return failed("precision");
}

export function convertCanvasNumeric(
  value: CanvasNumeric,
  from: CanvasUnit,
  to: CanvasUnit,
): CanvasNumericResult {
  if (from.dimension !== to.dimension) return failed("incompatible_units");
  const numerator = from.numerator * to.denominator;
  const denominator = from.denominator * to.numerator;
  if (numerator === denominator) return ok(value);
  return value.kind === "float"
    ? float((value.value * Number(numerator)) / Number(denominator))
    : divideExact(
        value.coefficient * numerator,
        power10(value.scale) * denominator,
      );
}

export function roundCanvasNumeric(
  value: CanvasNumeric,
  digits: number,
  mode: "nearest" | "floor" | "ceil" = "nearest",
): CanvasNumericResult {
  if (!Number.isInteger(digits) || digits < 0 || digits > MAX_SCALE)
    return failed("domain");
  if (value.kind === "float") {
    const factor = 10 ** digits;
    const scaled = value.value * factor;
    const rounded =
      mode === "nearest"
        ? Math.sign(scaled) * Math.floor(Math.abs(scaled) + 0.5)
        : mode === "floor"
          ? Math.floor(scaled)
          : Math.ceil(scaled);
    return float(rounded / factor);
  }
  if (digits >= value.scale) return ok(value);
  const divisor = power10(value.scale - digits);
  const base = value.coefficient / divisor;
  const remainder = value.coefficient % divisor;
  let adjustment = 0n;
  if (mode === "nearest" && abs(remainder) * 2n >= divisor)
    adjustment = remainder > 0n ? 1n : -1n;
  else if (mode === "floor" && remainder < 0n) adjustment = -1n;
  else if (mode === "ceil" && remainder > 0n) adjustment = 1n;
  return exact(base + adjustment, digits);
}

export function negateCanvasNumeric(value: CanvasNumeric): CanvasNumeric {
  return value.kind === "exact"
    ? { ...value, coefficient: -value.coefficient }
    : { ...value, value: -value.value };
}

export function compareCanvasNumeric(
  left: CanvasNumeric,
  right: CanvasNumeric,
): CanvasNumericResult<number> {
  if (left.kind === "float" && right.kind === "float") {
    return ok(left.value < right.value ? -1 : left.value > right.value ? 1 : 0);
  }
  const a = integerExact(left);
  const b = integerExact(right);
  if (!a.ok || !b.ok || a.value.kind !== "exact" || b.value.kind !== "exact") {
    return failed("precision");
  }
  const l = a.value.coefficient * power10(b.value.scale);
  const r = b.value.coefficient * power10(a.value.scale);
  return ok(l < r ? -1 : l > r ? 1 : 0);
}

export type CanvasArithmetic = "+" | "-" | "*" | "/" | "%";

export function arithmeticCanvasNumeric(
  operator: CanvasArithmetic,
  left: CanvasNumeric,
  right: CanvasNumeric,
): CanvasNumericResult {
  if (left.kind === "float" && right.kind === "float") {
    if ((operator === "/" || operator === "%") && right.value === 0)
      return failed("domain");
    if (operator === "%") return float(left.value % right.value);
    return float(
      calculateArithmetic(
        { "+": "add", "-": "sub", "*": "mul", "/": "div" }[operator] as
          "add" | "sub" | "mul" | "div",
        left.value,
        right.value,
      ),
    );
  }
  const a = integerExact(left);
  const b = integerExact(right);
  if (!a.ok || !b.ok || a.value.kind !== "exact" || b.value.kind !== "exact") {
    return failed("precision");
  }
  const scale = Math.max(a.value.scale, b.value.scale);
  const l = a.value.coefficient * power10(scale - a.value.scale);
  const r = b.value.coefficient * power10(scale - b.value.scale);
  switch (operator) {
    case "+":
      return exact(l + r, scale);
    case "-":
      return exact(l - r, scale);
    case "%":
      return r ? exact(l % r, scale) : failed("domain");
    case "*":
      return exact(
        a.value.coefficient * b.value.coefficient,
        a.value.scale + b.value.scale,
      );
    case "/":
      return divideExact(l, r);
  }
}

export function powerCanvasNumeric(
  base: CanvasNumeric,
  exponent: CanvasNumeric,
): CanvasNumericResult {
  if (base.kind === "float" && exponent.kind === "float") {
    if (base.value === 0 && exponent.value < 0) return failed("domain");
    return float(Math.pow(base.value, exponent.value));
  }
  const exactBase = integerExact(base);
  const exactExponent = integerExact(exponent);
  if (
    !exactBase.ok ||
    exactBase.value.kind !== "exact" ||
    !exactExponent.ok ||
    exactExponent.value.kind !== "exact" ||
    exactExponent.value.scale !== 0 ||
    abs(exactExponent.value.coefficient) > 32n
  )
    return failed("precision");
  const { coefficient, scale } = exactBase.value;
  const exp = exactExponent.value.coefficient;
  const n = coefficient ** abs(exp);
  return exp < 0n
    ? divideExact(power10(scale * Number(-exp)), n)
    : exact(n, scale * Number(exp));
}

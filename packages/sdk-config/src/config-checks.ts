/** Checks shared by the configurations of plugins. */
type Check = (value: unknown) => boolean;

export const boolean: Check = (value) => typeof value === "boolean";

export const integer =
  (min: number, max: number): Check =>
  (value) =>
    Number.isInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max;

/** Up to `max` different entries. */
export const list =
  (check: Check, max = 32): Check =>
  (value) =>
    Array.isArray(value) &&
    value.length <= max &&
    new Set(value).size === value.length &&
    value.every(check);

export const pattern =
  (expression: RegExp): Check =>
  (value) =>
    typeof value === "string" && expression.test(value);

/** An exact path, or with a trailing slash everything below it. */
export const path = pattern(/^\/(?!\/)[^\s?#\\]{0,499}$/u);

export const hostname: Check = (value) =>
  pattern(/^(?:[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d])?\.)*[a-z\d-]{1,63}$/)(
    value,
  ) && (value as string).length <= 253;

/** Enough to point at something on purpose; the rest of CSS would only make a
 * page slower or a mistake harder to see. */
export const selector = pattern(
  /^(?=.{1,120}$)[a-z][a-z\d-]*$|^(?=.{1,120}$)(?:[a-z][a-z\d-]*)?(?:[.#][A-Za-z_][\w-]*|\[[a-z][a-z\d-]*(?:="[^"\\\]]*")?\])+$/,
);

/** Exactly these settings, each with a value that fits. */
export function configured(
  value: unknown,
  checks: Readonly<Record<string, Check>>,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  const keys = Object.keys(checks);
  return (
    Object.keys(config).length === keys.length &&
    keys.every((key) => checks[key](config[key]))
  );
}

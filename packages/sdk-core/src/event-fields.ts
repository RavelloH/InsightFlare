/** Small checks for the closed property schemas of system events. */
type Check = (value: unknown) => boolean;

export const oneOf =
  (values: readonly unknown[]): Check =>
  (value) =>
    values.includes(value);

export const integer =
  (min: number, max: number): Check =>
  (value) =>
    Number.isSafeInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max;

/** A non-empty string of at most `max` characters. */
export const string =
  (max: number): Check =>
  (value) =>
    typeof value === "string" &&
    !!value &&
    value.length <= max * 2 &&
    Array.from(value).length <= max;

/** Text on a control or link, unless a field allows more. */
export const LABEL_MAX_LENGTH = 64;
export const DAY_MS = 86_400_000;

export const label = string(LABEL_MAX_LENGTH);
export const identifier = label;
export const hostname = string(253);
export const localPath: Check = (value) =>
  string(500)(value) && (value as string).startsWith("/");
export const duration = integer(0, DAY_MS);

const own = (object: object, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);

/** Every required field is there and correct, optional ones are correct, and
 * there is nothing else. */
export function matches(
  properties: Record<string, unknown>,
  required: Readonly<Record<string, Check>>,
  optional: Readonly<Record<string, Check>> = {},
): boolean {
  return (
    Object.keys(required).every((key) => own(properties, key)) &&
    Object.keys(properties).every((key) => {
      const check = own(required, key)
        ? required[key]
        : own(optional, key)
          ? optional[key]
          : undefined;
      return !!check?.(properties[key]);
    })
  );
}

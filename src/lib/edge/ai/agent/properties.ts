import { CliUsageError } from "./ranges";

/** A value that events of one name carry. */
export interface EventProperty {
  /** A JSON pointer. Steps into a list are "*". */
  path: string;
  valueType: string;
  events: number;
}
export type ScalarProperty = EventProperty & {
  valueType: "string" | "number" | "boolean";
};

/** Orders and refunds have fixed properties. Their amounts are for revenue. */
export const SYSTEM_PROPERTIES: readonly ScalarProperty[] = [
  { path: "/kind", valueType: "string", events: 0 },
  { path: "/currency", valueType: "string", events: 0 },
];

/** What the model calls a property: /cart/size is prop.cart.size. */
export const propertyName = (path: string): string =>
  `prop.${path
    .slice(1)
    .split("/")
    .map((step) => step.replaceAll("~1", "/").replaceAll("~0", "~"))
    .join(".")}`;
export const isPropertyName = (name: string | undefined): name is string =>
  name !== undefined && /^prop[./]./.test(name);

export function findProperty(
  name: string,
  event: string,
  properties: readonly EventProperty[],
): ScalarProperty {
  const named = (match: (path: string) => boolean) =>
    properties
      .filter(({ path, valueType }) => valueType !== "null" && match(path))
      .sort((a, b) => b.events - a.events)[0];
  const lower = name.toLowerCase();
  const found =
    named((path) => propertyName(path) === name || `prop${path}` === name) ??
    named((path) => propertyName(path).toLowerCase() === lower);
  if (!found)
    throw new CliUsageError(
      `${event} has no property "${name}". Properties: ${
        properties.map(({ path }) => propertyName(path)).join(", ") || "none"
      }.`,
    );
  if (found.path.split("/").includes("*"))
    throw new CliUsageError(
      `${name} is inside a list, which cannot be grouped or measured.`,
    );
  return found as ScalarProperty;
}

/** Order numbers, addresses and the like would list single events. */
export function refuseIdentifiers(name: string, counts: readonly number[]) {
  if (counts.length >= 10 && counts.every((count) => count <= 1))
    throw new CliUsageError(
      `Every event has another value of ${name}, as with an id. Single events cannot be listed here.`,
    );
}

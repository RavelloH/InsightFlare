import { z } from "zod";

import { compareOptions, options, type QueryType, registry } from "./contract";

type Property = {
  const?: string;
  enum?: string[];
  oneOf?: Schema[];
  items?: Property;
};
type Schema = { properties?: Record<string, Property>; required?: string[] };

const LONG_ENUM = 6;
/** The choices of a parameter, unless there are so many that they are listed elsewhere. */
function choices(property: Property): string {
  if (property.items) {
    const items = choices(property.items);
    return items && `[${items}]`;
  }
  // The variants of an object, each with what it needs besides its kind.
  if (property.oneOf)
    return property.oneOf
      .map(
        ({ properties, required = [] }) =>
          [
            `{kind:${properties?.kind?.const}`,
            ...required.filter((name) => name !== "kind"),
          ].join(",") + "}",
      )
      .join("|");
  const values = property.enum ?? [];
  return values.length <= LONG_ENUM ? values.join("|") : "";
}

const LONG_CHOICES = 20;
/** `written` has the choices of earlier lines, which are not repeated. */
function parameters(schema: z.ZodType, written: Set<string>) {
  const { properties = {}, required = [] } = z.toJSONSchema(schema, {
    io: "input",
    // Filter trees and cursors are not needed to name a parameter.
    unrepresentable: "any",
  }) as Schema;
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([name]) => name !== "cursor")
      .map(([name, property]) => {
        let values = name === "interval" ? "" : choices(property);
        const key = `${name}:${values}`;
        if (written.has(key)) values = "as above";
        else if (values.length >= LONG_CHOICES) written.add(key);
        return [
          name,
          name +
            (required.includes(name) ? "" : "?") +
            (values && `:${values}`),
        ];
      }),
  );
}

let signatures: string | undefined;
/**
 * The parameters of each query, so that a model can call the tool without
 * reading the help first. Queries with the same ones share a line. They are made from the schemas that check the parameters.
 */
export function querySignatures() {
  return (signatures ??= writeSignatures());
}

function writeSignatures() {
  const written = new Set<string>();
  const lines = new Map<string, QueryType[]>();
  for (const type of Object.keys(registry) as QueryType[]) {
    let text = "see get_help first";
    if (type !== "explore") {
      const own = parameters(options[type], written);
      const compared = Object.hasOwn(compareOptions, type)
        ? parameters(
            compareOptions[type as keyof typeof compareOptions],
            written,
          )
        : {};
      // What it adds, or takes in another form.
      const more = Object.entries(compared)
        .filter(([name, value]) => own[name] !== value)
        .map(([, value]) => value);
      text =
        (Object.values(own).join(", ") || "none") +
        ("compare" in registry[type]
          ? `; compareTo${more.length ? ` with ${more.join(", ")}` : ""}`
          : "");
    }
    lines.set(text, [...(lines.get(text) ?? []), type]);
  }
  return [
    "type.view params. ? optional. Lists take cursor. Details in get_help.",
    ...[...lines].map(([text, types]) => `${types.join(", ")}: ${text}`),
  ].join("\n");
}

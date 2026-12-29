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
 * One line for each query, so that a model can call the tool without reading
 * the help first. They are made from the schemas that check the parameters.
 */
export function querySignatures() {
  const written = new Set<string>();
  return (signatures ??= [
    "type.view params. ? optional. Lists take cursor. Details in get_help.",
    ...(Object.keys(registry) as QueryType[]).map((type) => {
      if (type === "explore") return "explore: see get_help first";
      const own = parameters(options[type], written);
      const compared = Object.hasOwn(compareOptions, type)
        ? parameters(
            compareOptions[type as keyof typeof compareOptions],
            written,
          )
        : {};
      // What it adds, or takes in another form.
      const more = Object.entries(compared)
        .filter(([name, text]) => own[name] !== text)
        .map(([, text]) => text);
      return (
        `${type}: ${Object.values(own).join(", ") || "none"}` +
        ("compare" in registry[type]
          ? `; compareTo${more.length ? ` with ${more.join(", ")}` : ""}`
          : "")
      );
    }),
  ].join("\n"));
}

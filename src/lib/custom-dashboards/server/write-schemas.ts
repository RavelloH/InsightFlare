import { z } from "zod";

import { canvasTransformSchema } from "@/lib/analytics/canvas-transforms-schema";
import {
  dashboardCardInputSchema,
  dashboardCardV2Schema,
  dashboardConfigInputSchema,
  dashboardConfigV2Schema,
  dashboardQueryV2Schema,
  isCoveredTimeTransform,
} from "@/lib/custom-dashboards/contract/config-v2";
import { visualizationV2Schema } from "@/lib/custom-dashboards/contract/visualization-v2";

const URN = "urn:insightflare:dashboard:canvas-v2:";
const HELP_ITEM = "dashboard_schema_";

/** One document for each part a caller may need alone: a card with one chart
 * and one query should not cost the description of every other kind. */
const modules = new Map<string, z.ZodType>([
  ["config", dashboardConfigV2Schema],
  ["card", dashboardCardV2Schema],
  ["query", dashboardQueryV2Schema],
  ["visualization", visualizationV2Schema],
  ["transform", canvasTransformSchema],
]);
for (const option of dashboardQueryV2Schema.options) {
  modules.set("query_" + option.shape.kind.value, option);
  if ("definition" in option.shape)
    for (const rows of option.shape.definition.options)
      modules.set("explore_" + rows.shape.source.value, rows);
}
for (const option of visualizationV2Schema.options)
  modules.set("visualization_" + option.shape.mode.value, option);
const refused = new Set<string>();
for (const option of canvasTransformSchema.options) {
  const kind = option.shape.kind.value;
  // The union names steps no card may use; help does not offer them.
  if (isCoveredTimeTransform(kind)) refused.add(URN + "transform_" + kind);
  modules.set("transform_" + kind, option);
}

/** The older format is still accepted, but only the current one is shown. */
const names = new Map<unknown, string>([
  ...[...modules].map(([name, schema]) => [schema, name] as const),
  [dashboardConfigInputSchema, "config"],
  [dashboardCardInputSchema, "card"],
]);

/** The SDK carries both text and structured copies. Keep shared Canvas
 * subtrees as exact standalone documents rather than tripling them in one
 * response. These identifiers are not network URLs. */
export function canvasWriteSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    override({ zodSchema, jsonSchema }) {
      const part: unknown = zodSchema;
      const name = names.get(part);
      if (name === undefined || part === schema) {
        if (part === canvasTransformSchema && jsonSchema.oneOf)
          jsonSchema.oneOf = jsonSchema.oneOf.filter(
            (option) =>
              typeof option !== "object" || !refused.has(String(option.$ref)),
          );
        return;
      }
      for (const field of Object.keys(jsonSchema))
        Reflect.deleteProperty(jsonSchema, field);
      jsonSchema.$ref = URN + name;
    },
  });
}

const link = (name: string) => ({
  id: URN + name,
  help: {
    topic: "save_resource",
    item: HELP_ITEM + name,
    detail: "schema",
  },
});

/** Where to read the documents a schema refers to directly. */
export function schemaLinks(schema: unknown) {
  const found = JSON.stringify(schema).matchAll(
    /"\$ref":"urn:insightflare:dashboard:canvas-v2:(\w+)"/g,
  );
  return [...new Set([...found].map(([, name]) => name!))].map(link);
}

export function dashboardWriteSchemaModule(item: string) {
  const name = item.slice(HELP_ITEM.length);
  const schema = modules.get(name);
  if (!schema || refused.has(URN + name)) return undefined;
  return { ...canvasWriteSchema(schema), $id: URN + name };
}

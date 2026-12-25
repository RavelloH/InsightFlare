import {
  AnalyticsTimeRangeInputDtoSchema,
  InlineQueryFilterDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { ScopedExploreExecutionRequestSchema } from "@/lib/api-v1/contract/dto/explore";

import { queryTypes, schemas, type Tool } from "./contract";

const FILTER_TREE =
  'Filter syntax tree. Prefer type=dsl, which can express the same filters; for the tree see get_help({topic:"process_filter",detail:"schema"}).';
const FILTER_OBJECT =
  'Filter object ({type:"dsl",expression}, {type:"inline",expression}, or {type:"saved",id}). See query.filter or get_help({topic:"process_filter",detail:"schema"}).';
const TIME_RANGE_OBJECT =
  'Time range ({kind:"preset",preset,timeZone?} or {kind:"absolute",from,to,timeZone?}). See query.timeRange.';
const SCOPED_EXPLORE_QUERY =
  'Scoped explore query object with capability, timeRange, and capability-specific fields. See get_help({topic:"query_scoped_explore",detail:"schema"}).';
const BATCH_QUERY_TYPE =
  'Query type (same values as query.type except "explore"). See get_help({topic:"query_batch",detail:"schema"}).';
const DISCOVER_QUERY_TYPE =
  "Scope metric, dimension or capability discovery to one query (same values as query.type).";

const batchQueryTypeSchema =
  schemas.query_batch.shape.queries.element.shape.type;

function replaceSchema(
  target: Record<string, unknown>,
  replacement: Record<string, unknown>,
) {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
  Object.assign(target, replacement);
}

/**
 * The input schema a tool shows in the tool list. A client loads the whole
 * list before the first call and it has to fit into one response, so parts
 * that several tools would repeat are described instead of written out: the
 * filter syntax tree, repeated filter/queryType sub-schemas, scoped explore
 * query variants, and the pattern of a timestamp. Calls are validated against
 * the complete schema, which get_help returns.
 */
export function advertisedInput(name: Tool) {
  const schema = schemas[name];
  const standard = schema["~standard"];
  type Options = Parameters<typeof standard.jsonSchema.input>[0];
  return {
    ...schema,
    "~standard": {
      ...standard,
      jsonSchema: {
        ...standard.jsonSchema,
        input(options: Options) {
          const result = standard.jsonSchema.input({
            ...options,
            libraryOptions: {
              ...options.libraryOptions,
              override({
                zodSchema,
                jsonSchema,
              }: {
                zodSchema: unknown;
                jsonSchema: Record<string, unknown>;
              }) {
                if (jsonSchema.format === "date-time")
                  delete jsonSchema.pattern;
                if (zodSchema === InlineQueryFilterDtoSchema)
                  jsonSchema.properties = {
                    ...(jsonSchema.properties as object),
                    expression: { type: "object", description: FILTER_TREE },
                  };
                if (zodSchema === ScopedExploreExecutionRequestSchema)
                  jsonSchema.properties = {
                    ...(jsonSchema.properties as object),
                    query: {
                      type: "object",
                      description: SCOPED_EXPLORE_QUERY,
                    },
                  };
                if (zodSchema === SiteQueryFilterDtoSchema && name !== "query")
                  replaceSchema(jsonSchema, {
                    type: "object",
                    description: FILTER_OBJECT,
                  });
                if (
                  zodSchema === AnalyticsTimeRangeInputDtoSchema &&
                  name !== "query"
                )
                  replaceSchema(jsonSchema, {
                    type: "object",
                    description: TIME_RANGE_OBJECT,
                  });
                if (zodSchema === queryTypes && name === "discover")
                  replaceSchema(jsonSchema, {
                    type: "string",
                    description: DISCOVER_QUERY_TYPE,
                  });
                if (zodSchema === batchQueryTypeSchema)
                  replaceSchema(jsonSchema, {
                    type: "string",
                    description: BATCH_QUERY_TYPE,
                  });
              },
            },
          });
          // The tree is recursive, so its definitions are listed separately.
          const { $defs, ...rest } = result;
          return $defs && !JSON.stringify(rest).includes('"$ref"')
            ? rest
            : result;
        },
      },
    },
  };
}

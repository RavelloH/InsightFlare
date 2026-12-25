import { InlineQueryFilterDtoSchema } from "@/lib/api-v1/contract/dto/analytics";

import { compareTo, query, schemas, type Tool } from "./contract";
import { querySignatures } from "./query-signatures";

const FILTER_TREE =
  'Filter syntax tree. Prefer type=dsl, which can express the same filters; for the tree see get_help({topic:"process_filter",detail:"schema"}).';

const batchQuery = schemas.query_batch.shape.queries.element;
/** Fields of a batch query that only refer to those of the query tool. */
const SHARED_FIELDS = [
  "mode",
  "timeRange",
  "filter",
  "scope",
  "compareTo",
  "resultFields",
] as const satisfies (keyof typeof batchQuery.shape)[];

/**
 * The input schema a tool shows in the tool list. A client loads the whole
 * list before the first call and it has to fit into one response, so parts
 * that several tools would repeat are described instead of written out: the
 * filter syntax tree, the pattern of a timestamp and the range and filter of a
 * comparison. The lengths of texts are left out. Calls are validated against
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
              // Its request variants share most of their fields.
              ...(name === "query_scoped_explore" ? { reused: "ref" } : {}),
              override({
                zodSchema,
                jsonSchema,
              }: {
                zodSchema: unknown;
                jsonSchema: Record<string, unknown>;
              }) {
                if (jsonSchema.format === "date-time")
                  delete jsonSchema.pattern;
                // A call beyond these limits is answered with them.
                if (jsonSchema.type === "string") {
                  delete jsonSchema.minLength;
                  delete jsonSchema.maxLength;
                }
                if (zodSchema === batchQuery)
                  jsonSchema.properties = {
                    ...(jsonSchema.properties as object),
                    ...Object.fromEntries(
                      SHARED_FIELDS.map((field) => [
                        field,
                        { description: "As in the query tool." },
                      ]),
                    ),
                  };
                if (zodSchema === compareTo)
                  jsonSchema.properties = {
                    timeRange: {
                      type: "object",
                      description: "Written like timeRange of the query.",
                    },
                    filter: {
                      type: ["object", "null"],
                      description:
                        "Written like filter of the query. Omit to use the same filter; null for none.",
                    },
                  };
                if (zodSchema === query.shape.params) {
                  // Any object, which its type already says.
                  delete jsonSchema.propertyNames;
                  delete jsonSchema.additionalProperties;
                  jsonSchema.description = querySignatures();
                }
                if (zodSchema === InlineQueryFilterDtoSchema)
                  jsonSchema.properties = {
                    ...(jsonSchema.properties as object),
                    expression: { type: "object", description: FILTER_TREE },
                  };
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

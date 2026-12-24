import { InlineQueryFilterDtoSchema } from "@/lib/api-v1/contract/dto/analytics";

import { schemas, type Tool } from "./contract";

const FILTER_TREE =
  'Filter syntax tree. Prefer type=dsl, which can express the same filters; for the tree see get_help({topic:"process_filter",detail:"schema"}).';

/**
 * The input schema a tool shows in the tool list. A client loads the whole
 * list before the first call and it has to fit into one response, so parts
 * that several tools would repeat are described instead of written out: the
 * filter syntax tree and the pattern of a timestamp. Calls are validated
 * against the complete schema, which get_help returns.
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

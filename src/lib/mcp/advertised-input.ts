import {
  AnalyticsTimeRangeInputDtoSchema,
  InlineQueryFilterDtoSchema,
  SiteQueryFilterDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { ScopedExploreExecutionRequestSchema } from "@/lib/api-v1/contract/dto/explore";
import { SessionPathSearchDtoSchema } from "@/lib/api-v1/contract/dto/session-path-options";

import { compareTo, query, queryTypes, schemas, type Tool } from "./contract";
import { resourceSubject } from "./operations";
import { querySignatures } from "./query-signatures";

const FILTER_TREE =
  'Filter syntax tree, see get_help({topic:"process_filter",detail:"schema"}). Prefer type=dsl.';
const FILTER_OBJECT =
  'Filter object ({type:"dsl",expression}, {type:"inline",expression}, or {type:"saved",id}). See query.filter or get_help({topic:"process_filter",detail:"schema"}).';
const TIME_RANGE_OBJECT =
  'Time range ({kind:"preset",preset,timeZone?} or {kind:"absolute",from,to,timeZone?}). See query.timeRange.';
const RESOURCE_SUBJECT =
  'Resource subject ({type:"site",id}, {type:"team",id}, or {type:"personal"}). See get_resource.subject.';
const SCOPED_EXPLORE_QUERY =
  'Scoped explore query object with capability, timeRange, and capability-specific fields. See get_help({topic:"query_scoped_explore",detail:"schema"}).';
const SESSION_PATH_SEARCH =
  'Session path options for type="session" (same options as session_paths plus optional at/path). See get_help({topic:"search_records",detail:"schema"}).';
const DISCOVER_QUERY_TYPE =
  'Scope metric, dimension or capability discovery to one query (e.g. "traffic.summary"). See get_help({topic:"discover",detail:"schema"}).';
const SITE_SETTINGS_DATA =
  'Settings payload for the selected type. See get_help({topic:"update_site_settings",detail:"schema"}) for per-type dataSchemas.';

function replaceSchema(
  target: Record<string, unknown>,
  replacement: Record<string, unknown>,
) {
  for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
  Object.assign(target, replacement);
}

type ObjectJsonSchema = Record<string, unknown> & {
  type?: unknown;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: unknown;
};

/**
 * Flatten a top-level discriminated-union JSON Schema into a root object
 * schema for strict MCP clients while leaving runtime Zod validation intact.
 */
function flattenTopLevelUnion(
  result: Record<string, unknown>,
  name: Tool,
): Record<string, unknown> {
  if (!Array.isArray(result.oneOf) || result.oneOf.length === 0) return result;
  const branches = result.oneOf as ObjectJsonSchema[];
  if (
    !branches.every(
      (branch) =>
        branch &&
        typeof branch === "object" &&
        branch.type === "object" &&
        branch.properties &&
        typeof branch.properties === "object" &&
        !Array.isArray(branch.properties),
    )
  )
    return result;

  const keys: string[] = [];
  for (const branch of branches) {
    for (const key of Object.keys(branch.properties!)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }

  const properties: Record<string, Record<string, unknown>> = {};
  for (const key of keys) {
    const defs = branches
      .map((branch) => branch.properties![key])
      .filter((prop): prop is Record<string, unknown> => prop !== undefined);
    if (
      defs.length === branches.length &&
      defs.every(
        (prop) => prop.type === "string" && typeof prop.const === "string",
      )
    ) {
      properties[key] = {
        type: "string",
        enum: defs.map((prop) => prop.const as string),
      };
    } else if (name === "update_site_settings" && key === "data") {
      properties[key] = {
        type: "object",
        description: SITE_SETTINGS_DATA,
      };
    } else if (name === "query_system" && key === "limit") {
      const { default: _default, ...rest } = defs[0]!;
      properties[key] = {
        ...rest,
        description: "task_runs only. Defaults to 20.",
      };
    } else {
      properties[key] = { ...defs[0]! };
    }
  }

  const requiredSets = branches.map((branch) => new Set(branch.required ?? []));
  const required = (branches[0]!.required ?? []).filter((key) =>
    requiredSets.every((set) => set.has(key)),
  );
  const allStrict = branches.every(
    (branch) => branch.additionalProperties === false,
  );

  return {
    ...(typeof result.$schema === "string" ? { $schema: result.$schema } : {}),
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...(allStrict ? { additionalProperties: false } : {}),
  };
}

const batchQuery = schemas.query_batch.shape.queries.element;
/** Fields of a batch query that only refer to those of the query tool. */
const SHARED_FIELDS = [
  "view",
  "subject",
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
 * filter syntax tree, repeated filter/timeRange/queryType sub-schemas, scoped
 * explore query variants, and the range and filter of a comparison. The
 * patterns and lengths of texts are left out. Calls are validated against the
 * complete schema, which get_help returns.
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
                // A call beyond these limits is answered with them.
                if (jsonSchema.type === "string") {
                  delete jsonSchema.pattern;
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
                      description:
                        "As in the query, or {kind:previous} for the same length before it.",
                    },
                    filter: {
                      type: ["object", "null"],
                      description:
                        "Defaults to that of the query; null for none.",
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
                if (zodSchema === resourceSubject && name !== "get_resource")
                  replaceSchema(jsonSchema, {
                    type: "object",
                    description: RESOURCE_SUBJECT,
                  });
                if (zodSchema === queryTypes && name === "discover")
                  replaceSchema(jsonSchema, {
                    type: "string",
                    description: DISCOVER_QUERY_TYPE,
                  });
                if (zodSchema === SessionPathSearchDtoSchema)
                  replaceSchema(jsonSchema, {
                    type: "object",
                    description: SESSION_PATH_SEARCH,
                  });
              },
            },
          });
          // The tree is recursive, so its definitions are listed separately.
          const flattened = flattenTopLevelUnion(result, name);
          const { $defs, ...rest } = flattened;
          return $defs && !JSON.stringify(rest).includes('"$ref"')
            ? rest
            : flattened;
        },
      },
    },
  };
}

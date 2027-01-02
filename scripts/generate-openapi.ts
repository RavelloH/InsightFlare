#!/usr/bin/env tsx

import { createHash } from "node:crypto";

import { readFileSync, renameSync, writeFileSync } from "fs";
import { resolve } from "path";
import YAML from "yaml";

import { createScriptLogger } from "./shared/logger";
import { buildApiV1OpenApiPaths } from "./api-v1-openapi";
import { apiV1OperationDocs, apiV1TagDocs } from "./api-v1-operation-docs";
import {
  childExampleContext,
  type ExampleContext,
  fallbackNumber,
  fallbackString,
  fitsSchema,
  objectRuleExample,
  refineObject,
  rootExampleContext,
  ruleExample,
} from "./api-v1-response-examples";

const ROOT = resolve(import.meta.dirname, "..");
const rlog = createScriptLogger();
const MAX_CURSOR_LENGTH = 12_288;

function writeAtomically(path: string, content: string): void {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, content, "utf8");
  renameSync(temporaryPath, path);
}

function getAppVersion(): string {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  return pkg.version;
}

type HttpMethod =
  "get" | "post" | "put" | "patch" | "delete" | "options" | "head";

interface Operation {
  operationId: string;
  summary: string;
  description: string;
  tags: string[];
  security?: Array<Record<string, unknown>>;
  parameters?: unknown[];
  requestBody?: unknown;
  responses: Record<string, unknown>;
  "x-required-scopes"?: string[];
  "x-internal"?: boolean;
}

interface OpenAPISpec {
  openapi: string;
  info: Record<string, unknown>;
  externalDocs?: Record<string, unknown>;
  servers: Array<{ url: string; description: string }>;
  security: Array<Record<string, unknown>>;
  tags: Array<{ name: string; description: string }>;
  paths: Record<
    string,
    Partial<Record<HttpMethod, Operation>> & { parameters?: unknown[] }
  >;
  components: {
    schemas: Record<string, unknown>;
    securitySchemes: Record<string, unknown>;
    parameters: Record<string, unknown>;
    responses: Record<string, unknown>;
  };
}

const json = "application/json";

function ref(name: string) {
  return { $ref: `#/components/schemas/${name}` };
}

function parameterRef(name: string) {
  return { $ref: `#/components/parameters/${name}` };
}

function response(description: string, schema: string, example?: unknown) {
  return {
    description,
    content: {
      [json]: {
        schema: ref(schema),
        ...(example ? { example } : {}),
      },
    },
  };
}

function requestBody(schema: string, description?: string) {
  return {
    required: true,
    ...(description ? { description } : {}),
    content: { [json]: { schema: ref(schema) } },
  };
}

function envelope(dataSchema: unknown, description = "Response envelope.") {
  return {
    description,
    allOf: [
      ref("SuccessEnvelope"),
      {
        type: "object",
        description,
        properties: {
          data: dataSchema,
        },
      },
    ],
  };
}

function listEnvelope(
  itemSchema: unknown,
  description = "Response envelope for list results.",
) {
  return {
    description,
    allOf: [
      ref("ListEnvelope"),
      {
        type: "object",
        description,
        properties: {
          data: {
            type: "array",
            items: itemSchema,
          },
        },
      },
    ],
  };
}

function paginatedEnvelope(
  itemSchema: unknown,
  description = "Response envelope for paginated list results.",
) {
  return {
    description,
    allOf: [
      ref("SuccessEnvelope"),
      {
        type: "object",
        description,
        required: ["data"],
        properties: {
          data: {
            type: "object",
            required: ["items", "pagination"],
            properties: {
              items: {
                type: "array",
                items: itemSchema,
              },
              pagination: ref("PaginationMeta"),
            },
            additionalProperties: false,
          },
        },
      },
    ],
  };
}

function ok(schema: string, description = "Successful response") {
  return response(description, schema);
}

function schemaRefName(schema: unknown): string | null {
  if (!schema || typeof schema !== "object" || !("$ref" in schema)) {
    return null;
  }
  return (
    String((schema as { $ref: string }).$ref)
      .split("/")
      .at(-1) ?? null
  );
}

type SchemaVisitor = (schema: Record<string, unknown>) => void;

const schemaChildKeys = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

const schemaChildArrayKeys = new Set([
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
]);

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const schema = value as Record<string, unknown>;
  return [
    "$defs",
    "$ref",
    "additionalProperties",
    "allOf",
    "anyOf",
    "const",
    "enum",
    "format",
    "items",
    "not",
    "oneOf",
    "pattern",
    "properties",
    "type",
  ].some((key) => key in schema);
}

function visitSchemaChildren(
  schema: Record<string, unknown>,
  visitor: SchemaVisitor,
): void {
  for (const [key, value] of Object.entries(schema)) {
    if (
      key === "properties" ||
      key === "$defs" ||
      key === "patternProperties"
    ) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      for (const child of Object.values(value)) {
        if (isSchemaObject(child)) visitor(child);
      }
      continue;
    }
    if (schemaChildKeys.has(key)) {
      if (isSchemaObject(value)) visitor(value);
      continue;
    }
    if (schemaChildArrayKeys.has(key)) {
      if (!Array.isArray(value)) continue;
      for (const child of value) {
        if (isSchemaObject(child)) visitor(child);
      }
    }
  }
}

function stableSchemaKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableSchemaKey).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableSchemaKey(
            (value as Record<string, unknown>)[key],
          )}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hasNonComponentReference(schema: Record<string, unknown>): boolean {
  let invalid = false;
  const visit = (current: Record<string, unknown>) => {
    if (
      typeof current.$ref === "string" &&
      !current.$ref.startsWith("#/components/")
    ) {
      invalid = true;
      return;
    }
    visitSchemaChildren(current, visit);
  };
  visit(schema);
  return invalid;
}

/** Where a root schema is used: the operation and the role it plays there. */
type SchemaUse = { operationId: string; name: string };

function forEachOperationSchema(
  spec: OpenAPISpec,
  visitor: (schema: Record<string, unknown>, use: SchemaUse) => void,
): void {
  for (const pathItem of Object.values(spec.paths)) {
    for (const operation of Object.values(pathItem)) {
      if (
        !operation ||
        typeof operation !== "object" ||
        Array.isArray(operation)
      ) {
        continue;
      }
      const operationId = String(
        (operation as unknown as Record<string, unknown>).operationId ?? "",
      );
      for (const parameter of operation.parameters ?? []) {
        const entry =
          parameter &&
          typeof parameter === "object" &&
          !Array.isArray(parameter)
            ? (parameter as Record<string, unknown>)
            : undefined;
        const schema = entry?.schema;
        if (isSchemaObject(schema)) {
          visitor(schema, { operationId, name: String(entry?.name ?? "") });
        }
      }
      const requestContents = (
        operation.requestBody as
          { content?: Record<string, unknown> } | undefined
      )?.content;
      for (const content of Object.values(requestContents ?? {})) {
        const schema =
          content && typeof content === "object"
            ? (content as Record<string, unknown>).schema
            : undefined;
        if (isSchemaObject(schema)) {
          visitor(schema, { operationId, name: "request" });
        }
      }
      for (const response of Object.values(operation.responses ?? {})) {
        const responseContents = (
          response as { content?: Record<string, unknown> } | undefined
        )?.content;
        for (const content of Object.values(responseContents ?? {})) {
          const schema =
            content && typeof content === "object"
              ? (content as Record<string, unknown>).schema
              : undefined;
          if (isSchemaObject(schema)) {
            visitor(schema, { operationId, name: "response" });
          }
        }
      }
    }
  }
}

/** Like visitSchemaChildren, but also passes the property name of each child. */
function visitNamedSchemaChildren(
  schema: Record<string, unknown>,
  parentName: string,
  visitor: (schema: Record<string, unknown>, name: string) => void,
): void {
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" || key === "patternProperties") {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      for (const [name, child] of Object.entries(value)) {
        if (isSchemaObject(child)) visitor(child, name);
      }
      continue;
    }
    if (key === "$defs") {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      for (const child of Object.values(value)) {
        if (isSchemaObject(child)) visitor(child, parentName);
      }
      continue;
    }
    if (schemaChildKeys.has(key)) {
      if (isSchemaObject(value)) visitor(value, parentName);
      continue;
    }
    if (schemaChildArrayKeys.has(key) && Array.isArray(value)) {
      for (const child of value) {
        if (isSchemaObject(child)) visitor(child, parentName);
      }
    }
  }
}

function pascalCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");
}

/**
 * Readable component name from where a shared schema is used: the common
 * operationId prefix plus the property (or request/response role), e.g.
 * `SiteAnalyticsPage` or `SitesResponse`.
 */
function schemaNameFromUses(uses: SchemaUse[]): string | undefined {
  const operations = [...new Set(uses.map((use) => use.operationId))]
    .filter(Boolean)
    .sort();
  const names = [...new Set(uses.map((use) => use.name))].filter(Boolean);
  if (operations.length === 0 || names.length === 0) return undefined;
  const commonPrefix = (segments: string[][]) => {
    const prefix: string[] = [];
    for (let i = 0; i < segments[0].length; i += 1) {
      const segment = segments[0][i];
      if (segments.every((parts) => parts[i] === segment)) prefix.push(segment);
      else break;
    }
    return prefix;
  };
  const segments = operations.map((operation) => operation.split("."));
  let prefix = commonPrefix(segments);
  // Shared by site and team operations: name it after what they have in common.
  if (
    prefix.length === 0 &&
    segments.every((parts) => parts[0] === "site" || parts[0] === "team")
  ) {
    prefix = commonPrefix(segments.map((parts) => parts.slice(1)));
  }
  const role =
    names.length === 1
      ? pascalCase(names[0])
      : names.every((name) => name === "request" || name === "response")
        ? "Body"
        : "Value";
  const owner = pascalCase(prefix.join(" "));
  // Without a common owner, prefix the role so it cannot collide with the
  // reserved legacy component names (e.g. `Pagination`).
  return `${owner || "Shared"}${role}`;
}

function schemaNameHint(schema: Record<string, unknown>): string | undefined {
  if (
    schema.type === "string" &&
    schema.format === "date-time" &&
    typeof schema.pattern === "string"
  ) {
    return "IsoDateTime";
  }

  const properties = schema.properties;
  if (
    !properties ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  ) {
    return undefined;
  }
  const names = new Set(Object.keys(properties));
  if (names.has("visualization") && names.has("queries"))
    return "DashboardCard";
  if (names.has("visualization") && names.has("slots"))
    return "DashboardCardV1";
  if (names.has("error") && names.has("meta")) return "ApiV1ErrorEnvelope";
  if (
    names.has("requestId") &&
    (names.size === 1 ||
      (names.size === 2 &&
        names.has("generatedAt") &&
        !(
          Array.isArray(schema.required) &&
          schema.required.includes("generatedAt")
        )))
  ) {
    return "ApiV1ResponseMeta";
  }
  if (
    names.size === 3 &&
    names.has("path") &&
    names.has("code") &&
    names.has("message")
  ) {
    return "ApiV1ErrorIssue";
  }
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.some(
      (variant) =>
        isSchemaObject(variant) &&
        (variant.properties as Record<string, unknown> | undefined)?.kind &&
        (
          (variant.properties as Record<string, unknown>).kind as Record<
            string,
            unknown
          >
        ).const === "absolute",
    ) &&
    schema.oneOf.some(
      (variant) =>
        isSchemaObject(variant) &&
        (variant.properties as Record<string, unknown> | undefined)?.kind &&
        (
          (variant.properties as Record<string, unknown>).kind as Record<
            string,
            unknown
          >
        ).const === "preset",
    )
  ) {
    return "AnalyticsTimeRange";
  }
  return undefined;
}

function schemaComponentName(
  schema: Record<string, unknown>,
  key: string,
  uses: SchemaUse[],
): string {
  const hint = schemaNameHint(schema) ?? schemaNameFromUses(uses);
  if (hint) return hint;
  return `SharedSchema_${createHash("sha1").update(key).digest("hex").slice(0, 12)}`;
}

function rewriteSchemaChildren(
  schema: Record<string, unknown>,
  componentNames: Map<string, string>,
  replaceRoot: boolean,
): Record<string, unknown> {
  const key = stableSchemaKey(schema);
  const componentName = componentNames.get(key);
  if (replaceRoot && componentName) {
    return { $ref: `#/components/schemas/${componentName}` };
  }

  const result: Record<string, unknown> = { ...schema };
  for (const [childKey, value] of Object.entries(schema)) {
    if (
      childKey === "properties" ||
      childKey === "$defs" ||
      childKey === "patternProperties"
    ) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        result[childKey] = Object.fromEntries(
          Object.entries(value).map(([name, child]) => [
            name,
            isSchemaObject(child)
              ? rewriteSchemaChildren(child, componentNames, true)
              : child,
          ]),
        );
      }
      continue;
    }
    if (schemaChildKeys.has(childKey)) {
      if (isSchemaObject(value)) {
        result[childKey] = rewriteSchemaChildren(value, componentNames, true);
      }
      continue;
    }
    if (schemaChildArrayKeys.has(childKey) && Array.isArray(value)) {
      result[childKey] = value.map((child) =>
        isSchemaObject(child)
          ? rewriteSchemaChildren(child, componentNames, true)
          : child,
      );
    }
  }
  return result;
}

/** Factor repeated, self-contained JSON Schemas into OpenAPI components. */
function deduplicateOperationSchemas(spec: OpenAPISpec): void {
  const counts = new Map<
    string,
    {
      count: number;
      schema: Record<string, unknown>;
      uses: SchemaUse[];
      parents: Set<string>;
    }
  >();
  const collect = (
    schema: Record<string, unknown>,
    use: SchemaUse,
    parent = "",
  ) => {
    const key = stableSchemaKey(schema);
    const entry = counts.get(key) ?? {
      count: 0,
      schema,
      uses: [],
      parents: new Set(),
    };
    entry.count += 1;
    entry.uses.push(use);
    entry.parents.add(parent);
    counts.set(key, entry);
    visitNamedSchemaChildren(schema, use.name, (child, name) =>
      collect(child, { operationId: use.operationId, name }, key),
    );
  };
  forEachOperationSchema(spec, (schema, use) => collect(schema, use));

  const componentNames = new Map<string, string>();
  const definitions = new Map<string, Record<string, unknown>>();
  const existingByKey = new Map<string, string>();
  const usedNames = new Set(Object.keys(spec.components.schemas));
  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    existingByKey.set(stableSchemaKey(schema), name);
  }

  const repeated = new Map(
    [...counts].filter(
      ([key, entry]) =>
        entry.count >= 2 &&
        key.length >= 256 &&
        !hasNonComponentReference(entry.schema),
    ),
  );
  // A part that repeats only because its whole does needs no name of its own.
  const candidates = [...repeated]
    .filter(([, { count, parents }]) => {
      const [parent] = parents;
      return parents.size > 1 || repeated.get(parent!)?.count !== count;
    })
    .sort(([left], [right]) => left.localeCompare(right));

  for (const [key, entry] of candidates) {
    const existingName = existingByKey.get(key);
    if (existingName) {
      componentNames.set(key, existingName);
      continue;
    }
    const baseName = schemaComponentName(entry.schema, key, entry.uses);
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) name = `${baseName}${suffix++}`;
    usedNames.add(name);
    componentNames.set(key, name);
    definitions.set(name, JSON.parse(JSON.stringify(entry.schema)));
  }

  if (componentNames.size === 0) return;
  forEachOperationSchema(spec, (schema) => {
    const rewritten = rewriteSchemaChildren(schema, componentNames, true);
    for (const key of Object.keys(schema)) {
      Reflect.deleteProperty(schema, key);
    }
    Object.assign(schema, rewritten);
  });
  for (const [name, schema] of definitions) {
    spec.components.schemas[name] = rewriteSchemaChildren(
      schema,
      componentNames,
      false,
    );
  }
}

function jsonContent(container: unknown) {
  if (!container || typeof container !== "object") return null;
  return (container as { content?: Record<string, unknown> }).content?.[
    json
  ] as
    | {
        schema?: unknown;
        example?: unknown;
        examples?: Record<string, unknown>;
      }
    | undefined;
}

function errorResponses(...codes: string[]) {
  const map: Record<string, unknown> = {};
  for (const code of codes) {
    const name =
      code === "400"
        ? "BadRequest"
        : code === "401"
          ? "Unauthorized"
          : code === "403"
            ? "Forbidden"
            : code === "404"
              ? "NotFound"
              : code === "409"
                ? "Conflict"
                : code === "413"
                  ? "PayloadTooLarge"
                  : code === "405"
                    ? "MethodNotAllowed"
                    : "InternalError";
    map[code] = { $ref: `#/components/responses/${name}` };
  }
  return map;
}

function requiredScopesForOperation(input: Operation): string[] {
  if (input.security && input.security.length === 0) return [];
  if (input["x-required-scopes"]) return input["x-required-scopes"];

  const [tag] = input.tags;
  const isWrite = /^(create|update|delete)/i.test(input.operationId);

  if (tag === "Analytics" || tag === "Events" || tag === "Visitors") {
    return ["analytics:read"];
  }
  if (tag === "Sessions" || tag === "Performance" || tag === "Realtime") {
    return ["analytics:read"];
  }
  if (tag === "Batch") return ["analytics:read"];
  if (tag === "Sites") return isWrite ? ["site:write"] : ["site:read"];
  if (tag === "Settings") {
    return isWrite ? ["site_config:write"] : ["site_config:read"];
  }
  if (tag === "Funnels") {
    return isWrite ? ["site_config:write"] : ["analytics:read"];
  }
  if (tag === "Team") return ["site:read"];

  return [];
}

function op(input: Operation): Operation {
  return {
    ...input,
    responses: { ...input.responses, ...errorResponses("405") },
    "x-required-scopes": requiredScopesForOperation(input),
  };
}

function queryParam(name: string, schema: unknown, description: string) {
  return { name, in: "query", schema, description };
}

function timeParams(includeInterval = false) {
  return [
    parameterRef("FromQueryParam"),
    parameterRef("ToQueryParam"),
    parameterRef("PresetQueryParam"),
    parameterRef("TimeZoneQueryParam"),
    ...(includeInterval ? [parameterRef("IntervalQueryParam")] : []),
  ];
}

function filterParam() {
  return parameterRef("FilterQueryParam");
}

function metricParam() {
  return parameterRef("MetricsQueryParam");
}

function cursorParams() {
  return [parameterRef("LimitQueryParam"), parameterRef("CursorQueryParam")];
}

function sortParam() {
  return queryParam(
    "sort",
    { type: "string", maxLength: 120 },
    "Sort field. Prefix with '-' for descending order.",
  );
}

const sampleSiteId = "550e8400-e29b-41d4-a716-446655440000";
const sampleTeamId = "550e8400-e29b-41d4-a716-446655440001";
const sampleTokenId = "550e8400-e29b-41d4-a716-446655440002";
const sampleEventId = "6f5d9b2c-b1d5-4d75-89aa-0b71ec1f9c00";
const sampleVisitorId = "0a1c1f5b-f529-44be-9f29-9b0b358c0001";
const sampleSessionId = "de0b8cf1-7fc6-40bd-8127-4c8e9f1c0001";
const sampleFunnelId = "7c10f7f2-0f8a-4788-b59d-289e69e95000";
const sampleGeneratedAt = "2026-06-26T12:00:00Z";
const healthReadyExample = {
  ok: true,
  service: "insightflare",
  now: sampleGeneratedAt,
  bindings: {
    d1: true,
    durableObject: true,
    kv: true,
    secret: true,
    taskRunner: true,
    r2Archive: false,
  },
};
const healthUnavailableExample = {
  ok: false,
  service: "insightflare",
  now: sampleGeneratedAt,
  bindings: {
    d1: true,
    durableObject: true,
    kv: true,
    secret: false,
    taskRunner: false,
    r2Archive: false,
  },
};
const sampleTimeRange = {
  from: "2026-05-27T00:00:00Z",
  to: "2026-06-26T00:00:00Z",
  timeZone: "Asia/Shanghai",
};

function meta(extra: Record<string, unknown> = {}) {
  return {
    requestId: "req_abc123",
    generatedAt: sampleGeneratedAt,
    ...extra,
  };
}

function success(data: unknown, extraMeta: Record<string, unknown> = {}) {
  return { data, meta: meta(extraMeta) };
}

function list(data: unknown[], extraMeta: Record<string, unknown> = {}) {
  return { data, meta: meta(extraMeta) };
}

function paginated(data: unknown[]) {
  return {
    data: {
      items: data,
      pagination: {
        limit: 100,
        returned: data.length,
        hasMore: true,
        nextCursor: "cur_next_abc",
      },
    },
    meta: meta(),
  };
}

const siteExample = {
  id: sampleSiteId,
  name: "Example Blog",
  domain: "example.com",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: sampleGeneratedAt,
  sharing: { publicEnabled: true, publicSlug: "example-blog" },
  links: {
    self: `/api/v1/sites/${sampleSiteId}`,
    tracking: `/api/v1/sites/${sampleSiteId}/tracking`,
    privacy: `/api/v1/sites/${sampleSiteId}/privacy`,
    sharing: `/api/v1/sites/${sampleSiteId}/sharing`,
    analyticsSchema: `/api/v1/sites/${sampleSiteId}/analytics/schema`,
    analyticsOverview: `/api/v1/sites/${sampleSiteId}/analytics/overview`,
    events: `/api/v1/sites/${sampleSiteId}/events`,
    visitors: `/api/v1/sites/${sampleSiteId}/visitors`,
    sessions: `/api/v1/sites/${sampleSiteId}/sessions`,
    realtimeSnapshot: `/api/v1/sites/${sampleSiteId}/realtime/snapshot`,
  },
};

const overviewMetricsExample = {
  views: 12500,
  sessions: 8300,
  visitors: 6100,
  bounces: 3200,
  bounceRate: 0.386,
  avgDurationMs: 506000,
  viewsPerSession: 1.51,
  approximateVisitors: false,
};

const eventExample = {
  id: sampleEventId,
  siteId: sampleSiteId,
  eventName: "signup",
  occurredAt: sampleGeneratedAt,
  sessionId: sampleSessionId,
  visitorId: sampleVisitorId,
  data: { plan: "pro" },
};

const visitorExample = {
  visitorId: sampleVisitorId,
  firstSeenAt: "2026-06-26T11:00:00Z",
  lastSeenAt: sampleGeneratedAt,
  views: 4,
  sessions: 1,
  events: 2,
  links: {
    self: `/api/v1/sites/${sampleSiteId}/visitors/${sampleVisitorId}`,
    sessions: `/api/v1/sites/${sampleSiteId}/visitors/${sampleVisitorId}/sessions`,
    events: `/api/v1/sites/${sampleSiteId}/visitors/${sampleVisitorId}/events`,
  },
};

const sessionExample = {
  sessionId: sampleSessionId,
  visitorId: sampleVisitorId,
  startedAt: "2026-06-26T11:45:00Z",
  endedAt: null,
  views: 3,
  events: 1,
  links: {
    self: `/api/v1/sites/${sampleSiteId}/sessions/${sampleSessionId}`,
    events: `/api/v1/sites/${sampleSiteId}/sessions/${sampleSessionId}/events`,
  },
};

const funnelExample = {
  id: sampleFunnelId,
  siteId: sampleSiteId,
  name: "Signup funnel",
  steps: [
    { type: "pageview", value: "/pricing", label: "Pricing" },
    { type: "event", value: "signup", label: "Signup" },
  ],
  createdAt: "2026-06-01T00:00:00Z",
  updatedAt: sampleGeneratedAt,
  links: {
    self: `/api/v1/sites/${sampleSiteId}/funnels/${sampleFunnelId}`,
    analysis: `/api/v1/sites/${sampleSiteId}/funnels/${sampleFunnelId}/analysis`,
  },
};

const funnelAnalysisExample = {
  steps: [
    {
      index: 0,
      label: "Pricing",
      type: "pageview",
      sessions: 1000,
      visitors: 920,
      conversionRate: 1,
      stepConversionRate: 1,
      dropOffSessions: 350,
      dropOffRate: 0.35,
    },
    {
      index: 1,
      label: "Signup",
      type: "event",
      sessions: 650,
      visitors: 610,
      conversionRate: 0.65,
      stepConversionRate: 0.65,
      dropOffSessions: 0,
      dropOffRate: 0,
    },
  ],
  summary: {
    totalSessions: 1000,
    convertedSessions: 650,
    totalVisitors: 920,
    convertedVisitors: 610,
    overallConversionRate: 0.65,
    largestDropOffStepIndex: 1,
  },
};

function buildSchemas(): Record<string, unknown> {
  const iso = { type: "string", format: "date-time" };
  const uuid = { type: "string", format: "uuid" };
  return {
    Meta: {
      type: "object",
      description: "Response metadata.",
      required: ["generatedAt"],
      properties: {
        requestId: {
          type: "string",
          description: "Request correlation identifier.",
        },
        generatedAt: {
          ...iso,
          description: "Response generation time in UTC.",
        },
        timeRange: ref("TimeRange"),
        interval: {
          type: "string",
          enum: ["minute", "hour", "day", "week", "month"],
        },
        partialFailure: { type: "boolean" },
      },
      additionalProperties: true,
    },
    LinkMap: {
      type: "object",
      description: "Machine-readable links for resource discovery.",
      additionalProperties: { type: "string" },
    },
    SuccessEnvelope: {
      type: "object",
      description: "Standard successful response envelope.",
      required: ["data", "meta"],
      properties: {
        data: {},
        links: ref("LinkMap"),
        meta: ref("Meta"),
      },
      additionalProperties: false,
    },
    ListEnvelope: {
      type: "object",
      description: "Standard list response envelope.",
      required: ["data", "meta"],
      properties: {
        data: { type: "array", items: {} },
        links: ref("LinkMap"),
        meta: ref("Meta"),
      },
      additionalProperties: false,
    },
    PaginationMeta: {
      type: "object",
      description: "Cursor pagination state.",
      required: ["limit", "returned", "hasMore", "nextCursor"],
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        returned: { type: "integer", minimum: 0, maximum: 1000 },
        hasMore: { type: "boolean" },
        nextCursor: { type: ["string", "null"], maxLength: MAX_CURSOR_LENGTH },
      },
      additionalProperties: false,
    },
    ErrorResponse: {
      type: "object",
      description: "Standard error response envelope.",
      example: {
        error: {
          code: "validation_failed",
          message: "Invalid request body.",
          details: { field: "steps" },
          help: {
            token: "/api/v1/token",
            documentation: "/.well-known/openapi.json",
          },
        },
        meta: meta(),
      },
      required: ["error", "meta"],
      properties: {
        error: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: {
              type: "string",
              enum: [
                "invalid_request",
                "invalid_json",
                "validation_failed",
                "invalid_api_key",
                "api_key_expired",
                "api_key_revoked",
                "insufficient_scope",
                "site_not_found",
                "resource_not_found",
                "conflict",
                "method_not_allowed",
                "payload_too_large",
                "internal_error",
              ],
            },
            message: { type: "string" },
            details: { type: "object", additionalProperties: true },
            help: {
              type: "object",
              properties: {
                token: { type: "string" },
                documentation: { type: "string" },
              },
            },
          },
        },
        meta: ref("Meta"),
      },
    },
    Preset: {
      type: "string",
      description:
        "Named time range preset. today: current calendar day in timeZone. yesterday: previous calendar day. last_7_days and last_30_days end at request time. this_week/last_week and this_month/last_month use calendar boundaries in timeZone.",
      enum: [
        "today",
        "yesterday",
        "last_7_days",
        "last_30_days",
        "this_week",
        "last_week",
        "this_month",
        "last_month",
      ],
    },
    TimeRange: {
      type: "object",
      description: "Resolved inclusive/exclusive time range.",
      required: ["from", "to", "timeZone"],
      properties: {
        from: { ...iso, description: "Inclusive start time." },
        to: { ...iso, description: "Exclusive end time." },
        timeZone: { type: "string", maxLength: 80 },
      },
    },
    TimeRangeInput: {
      type: "object",
      description:
        "Optional time range input. If from, to, and preset are omitted, analytics endpoints default to the last 7 days ending at request time. The default timeZone is UTC.",
      properties: {
        from: {
          ...iso,
          description: "Inclusive ISO 8601 start time.",
        },
        to: {
          ...iso,
          description: "Exclusive ISO 8601 end time.",
        },
        preset: ref("Preset"),
        timeZone: {
          type: "string",
          maxLength: 80,
          default: "UTC",
          description: "IANA time zone used to resolve presets.",
        },
      },
    },
    FilterScalar: { type: ["string", "number", "boolean", "null"] },
    FilterFieldTarget: {
      type: "object",
      required: ["kind", "field"],
      properties: {
        kind: { const: "field" },
        field: { type: "string", maxLength: 128 },
      },
      additionalProperties: false,
    },
    FilterEventPayloadTarget: {
      type: "object",
      required: ["kind", "path"],
      properties: {
        kind: { const: "event-payload" },
        path: {
          type: "string",
          pattern: "^/(?:[^/]|~[01])+(?:/(?:[^/]|~[01])+)*$",
          maxLength: 240,
        },
      },
      additionalProperties: false,
    },
    FilterTarget: {
      oneOf: [ref("FilterFieldTarget"), ref("FilterEventPayloadTarget")],
    },
    FilterCondition: {
      type: "object",
      required: ["kind", "target", "operator"],
      properties: {
        kind: { const: "condition" },
        target: ref("FilterTarget"),
        operator: {
          type: "string",
          enum: [
            "eq",
            "neq",
            "in",
            "notIn",
            "contains",
            "startsWith",
            "endsWith",
            "gt",
            "gte",
            "lt",
            "lte",
            "between",
            "exists",
            "notExists",
            "isNull",
            "notNull",
            "isEmpty",
            "notEmpty",
          ],
        },
        value: {
          oneOf: [
            ref("FilterScalar"),
            {
              type: "array",
              minItems: 1,
              maxItems: 128,
              items: ref("FilterScalar"),
            },
          ],
        },
      },
      additionalProperties: false,
    },
    FilterGroup: {
      type: "object",
      required: ["kind", "children"],
      properties: {
        kind: { type: "string", enum: ["and", "or"] },
        children: {
          type: "array",
          minItems: 1,
          maxItems: 128,
          items: ref("FilterExpression"),
        },
      },
      additionalProperties: false,
    },
    FilterNot: {
      type: "object",
      required: ["kind", "child"],
      properties: { kind: { const: "not" }, child: ref("FilterExpression") },
      additionalProperties: false,
    },
    FilterExpression: {
      oneOf: [ref("FilterCondition"), ref("FilterGroup"), ref("FilterNot")],
    },
    FilterDocument: {
      type: "object",
      description:
        "Canonical filter AST. Conditions use registered fields or event-payload JSON Pointer targets; group expressions compose AND/OR/NOT.",
      required: ["version", "root"],
      properties: {
        version: { const: 1 },
        root: { oneOf: [ref("FilterExpression"), { type: "null" }] },
      },
      additionalProperties: false,
    },
    MetricDefinition: {
      type: "object",
      description: "Metric available for analytics queries.",
      required: ["id", "key", "label", "type", "description"],
      properties: {
        id: { type: "string" },
        key: { type: "string" },
        label: { type: "string" },
        description: { type: "string" },
        unit: { type: "string", enum: ["count", "ratio", "milliseconds"] },
        type: { type: "string", enum: ["integer", "number", "rate"] },
        aggregation: {
          type: "string",
          enum: ["sum", "average", "ratio", "derived"],
        },
        filterable: { type: "boolean" },
        sortable: { type: "boolean" },
      },
    },
    DimensionDefinition: {
      type: "object",
      description: "Dimension available for analytics breakdowns and filters.",
      required: ["id", "key", "label", "type"],
      properties: {
        id: { type: "string" },
        key: { type: "string" },
        label: { type: "string" },
        description: { type: "string" },
        type: { type: "string" },
        filterable: { type: "boolean" },
        groupable: { type: "boolean" },
        sortable: { type: "boolean" },
      },
    },
    SiteAccess: {
      type: "object",
      description: "Sites this token may access.",
      required: ["mode", "siteIds"],
      properties: {
        mode: {
          type: "string",
          enum: ["all", "restricted"],
          description:
            "all means the token can access all current and future team sites; restricted means only listed siteIds.",
        },
        siteIds: { type: "array", items: uuid },
      },
    },
    Token: {
      type: "object",
      description: "Non-secret metadata for the current API token.",
      required: ["id", "name", "status", "team", "scopes", "siteAccess"],
      properties: {
        id: uuid,
        name: { type: "string", maxLength: 120 },
        status: {
          type: "string",
          enum: ["active", "expired", "revoked"],
          description:
            "active can be used; expired passed expiresAt; revoked was disabled.",
        },
        createdAt: iso,
        expiresAt: { type: ["string", "null"], format: "date-time" },
        lastUsedAt: { type: ["string", "null"], format: "date-time" },
        team: {
          type: "object",
          required: ["id", "name"],
          properties: { id: uuid, name: { type: "string", maxLength: 120 } },
        },
        scopes: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "site:read",
              "site:write",
              "site_config:read",
              "site_config:write",
              "analytics:read",
            ],
          },
        },
        siteAccess: ref("SiteAccess"),
      },
    },
    TokenResponse: envelope(ref("Token")),
    TokenCheckRequest: {
      type: "object",
      description:
        "Bulk permission check request for scopes and optional site access.",
      required: ["checks"],
      properties: {
        checks: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            required: ["scope"],
            properties: {
              scope: { type: "string", maxLength: 80 },
              siteId: uuid,
            },
          },
        },
      },
    },
    TokenCheckResponse: envelope({
      type: "object",
      properties: {
        checks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              scope: { type: "string" },
              siteId: uuid,
              allowed: { type: "boolean" },
              reason: {
                type: "string",
                enum: ["missing_scope", "site_not_allowed", "token_inactive"],
              },
            },
          },
        },
      },
    }),
    CapabilitiesFeatures: {
      type: "object",
      description: "Feature availability flags for the current token.",
      required: [
        "sites",
        "tracking",
        "privacy",
        "sharing",
        "analytics",
        "events",
        "visitors",
        "sessions",
        "funnels",
        "performance",
        "realtime",
        "exports",
        "batch",
      ],
      properties: {
        sites: { type: "boolean" },
        tracking: { type: "boolean" },
        privacy: { type: "boolean" },
        sharing: { type: "boolean" },
        analytics: { type: "boolean" },
        events: { type: "boolean" },
        visitors: { type: "boolean" },
        sessions: { type: "boolean" },
        funnels: { type: "boolean" },
        performance: { type: "boolean" },
        realtime: { type: "boolean" },
        exports: { type: "boolean" },
        batch: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapabilitiesLimits: {
      type: "object",
      description: "Runtime limits exposed to clients.",
      required: [
        "batchMaxRequests",
        "defaultTimeRangeDays",
        "maxTimeRangeDays",
        "defaultPageLimit",
        "maxPageLimit",
      ],
      properties: {
        batchMaxRequests: { type: "integer", minimum: 1 },
        defaultTimeRangeDays: { type: "integer", minimum: 1 },
        maxTimeRangeDays: { type: "integer", minimum: 1 },
        defaultPageLimit: { type: "integer", minimum: 1 },
        maxPageLimit: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
    Capabilities: {
      type: "object",
      description: "Runtime capabilities available to the current token.",
      required: ["apiVersion", "features", "limits", "links"],
      properties: {
        apiVersion: { type: "string" },
        features: ref("CapabilitiesFeatures"),
        limits: ref("CapabilitiesLimits"),
        links: ref("LinkMap"),
      },
      additionalProperties: false,
    },
    CapabilitiesResponse: envelope(ref("Capabilities")),
    RootDiscoveryResponse: envelope({
      type: "object",
      description: "API root discovery response with stable links.",
      properties: {
        version: { type: "string" },
        service: { type: "string" },
        links: ref("LinkMap"),
      },
    }),
    Team: {
      type: "object",
      properties: {
        id: uuid,
        name: { type: "string", maxLength: 120 },
        createdAt: iso,
        links: ref("LinkMap"),
      },
    },
    TeamResponse: envelope(ref("Team")),
    Site: {
      type: "object",
      description: "Tracked site resource.",
      required: [
        "id",
        "name",
        "domain",
        "createdAt",
        "updatedAt",
        "sharing",
        "links",
      ],
      properties: {
        id: uuid,
        name: { type: "string", maxLength: 120 },
        domain: { type: "string", maxLength: 255 },
        createdAt: iso,
        updatedAt: iso,
        sharing: ref("SharingSettings"),
        links: ref("LinkMap"),
      },
    },
    SiteCreateInput: {
      type: "object",
      description: "Input for creating a site in the current team.",
      required: ["name", "domain"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        domain: { type: "string", minLength: 1, maxLength: 255 },
        publicEnabled: {
          type: "boolean",
          default: false,
          description: "Whether the public sharing link is enabled.",
        },
        publicSlug: {
          type: "string",
          maxLength: 120,
          description:
            "Optional public sharing slug when publicEnabled is true.",
        },
      },
      additionalProperties: false,
    },
    SiteUpdateInput: {
      type: "object",
      description:
        "Partial update for site metadata and public sharing input fields.",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        domain: { type: "string", minLength: 1, maxLength: 255 },
        publicEnabled: {
          type: "boolean",
          description: "Whether the public sharing link is enabled.",
        },
        publicSlug: {
          type: "string",
          maxLength: 120,
          description:
            "Optional public sharing slug when publicEnabled is true.",
        },
      },
      additionalProperties: false,
    },
    SiteResponse: envelope(ref("Site")),
    SiteListResponse: listEnvelope(ref("Site")),
    TrackingSettings: {
      type: "object",
      description: "Tracking settings for the client script.",
      properties: {
        trackPageviews: { type: "boolean" },
        trackQuery: { type: "boolean" },
        trackHash: { type: "boolean" },
        trackCustomEvents: { type: "boolean" },
        trackEngagement: { type: "boolean" },
        trackWebVitals: { type: "boolean" },
        autoTrackOutboundLinks: { type: "boolean" },
        trackingStrength: {
          type: "string",
          enum: ["strong", "smart", "weak"],
          description:
            "Privacy-aware tracking mode. strong collects the richest allowed context; smart balances analytics and privacy; weak minimizes collection for stricter privacy needs.",
        },
        allowedDomains: {
          type: "array",
          items: { type: "string", maxLength: 255 },
          description:
            "Legacy domain allowlist projection. When versioned blocking rules (blockingRules v1 or v2) do not govern domains, GET returns the normalized legacy list without adding the site's primary domain; domain restriction takes effect only when entries compile into executable collector allow rules (include the site's primary domain if it should remain allowed), whereas an empty list or a legacy list whose entries compile to zero rules imposes no domain allowlist restriction. When versioned blocking rules (v1 or v2) govern domains, this legacy field is empty and effective domain filtering is governed by the versioned blocking rules.",
        },
        excludedPaths: {
          type: "array",
          items: { type: "string", maxLength: 2048 },
        },
      },
    },
    TrackingSettingsResponse: envelope(ref("TrackingSettings")),
    TrackingScriptResponse: envelope({
      type: "object",
      properties: {
        siteId: uuid,
        src: { type: "string", format: "uri" },
        snippet: { type: "string" },
      },
    }),
    PrivacySettings: {
      type: "object",
      description:
        "Privacy settings response for visitor data handling. Extended fields are returned only when `includeDetails=true`.",
      required: [
        "respectDoNotTrack",
        "anonymizeIp",
        "euMode",
        "visitorTokenMode",
        "dataRetentionDays",
      ],
      additionalProperties: false,
      properties: {
        respectDoNotTrack: { type: "boolean" },
        anonymizeIp: { type: "boolean", enum: [true] },
        euMode: { type: "boolean" },
        trackingStrength: {
          type: "string",
          enum: ["strong", "smart", "weak"],
          description:
            "Effective visitor identification strength (`strong`, `smart`, or `weak`). Included when `includeDetails=true`.",
        },
        visitorIdentificationMode: {
          type: "string",
          enum: [
            "persistent_local_storage",
            "eu_daily_hash_non_eu_local_storage",
            "daily_server_hash",
          ],
          readOnly: true,
          description:
            "Derived visitor identification behavior: `persistent_local_storage` for `strong`, `eu_daily_hash_non_eu_local_storage` for `smart`, or `daily_server_hash` for `weak`. Included when `includeDetails=true`.",
        },
        trafficRetentionPolicy: {
          type: "string",
          enum: ["indefinite"],
          readOnly: true,
          description:
            "D1 analytics traffic retention policy. Built-in scheduled maintenance never deletes visit or event tables. Included when `includeDetails=true`.",
        },
        visitorTokenMode: {
          type: "string",
          enum: ["daily"],
          deprecated: true,
          readOnly: true,
          description:
            "Deprecated legacy v1 field retained for compatibility. Always returns `daily`; request `includeDetails=true` and inspect `trackingStrength` and `visitorIdentificationMode` for actual visitor identification behavior.",
        },
        dataRetentionDays: {
          type: "integer",
          enum: [180],
          deprecated: true,
          readOnly: true,
          description:
            "Deprecated legacy v1 field retained for compatibility. Always returns `180`; D1 traffic tables are retained indefinitely (request `includeDetails=true` to inspect `trafficRetentionPolicy`).",
        },
      },
    },
    UpdatePrivacySettingsRequest: {
      type: "object",
      description: "Writable privacy settings patch payload.",
      additionalProperties: false,
      properties: {
        respectDoNotTrack: { type: "boolean" },
        euMode: { type: "boolean" },
        trackingStrength: {
          type: "string",
          enum: ["strong", "smart", "weak"],
        },
      },
    },
    PrivacySettingsResponse: envelope(ref("PrivacySettings")),
    SharingSettings: {
      type: "object",
      description: "Public sharing settings for a site.",
      properties: {
        publicEnabled: { type: "boolean" },
        publicSlug: { type: ["string", "null"], maxLength: 80 },
      },
    },
    SharingSettingsResponse: envelope(ref("SharingSettings")),
    AnalyticsSchemaResponse: envelope({
      type: "object",
      description:
        "Schema discovery response listing supported metrics, dimensions, filters, operators, intervals, and presets.",
      properties: {
        metrics: { type: "array", items: ref("MetricDefinition") },
        dimensions: { type: "array", items: ref("DimensionDefinition") },
        filters: { type: "array", items: { type: "string" } },
        operators: { type: "array", items: { type: "string" } },
        filterProtocol: {
          type: "object",
          required: ["version", "urlGrammar", "fields"],
          properties: {
            version: { const: 1 },
            urlGrammar: { type: "string" },
            fields: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "valueKind", "operators"],
                properties: {
                  id: { type: "string" },
                  valueKind: {
                    type: "string",
                    enum: [
                      "string",
                      "enum",
                      "number",
                      "boolean",
                      "date",
                      "datetime",
                      "json-scalar",
                    ],
                  },
                  operators: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        intervals: { type: "array", items: { type: "string" } },
        presets: { type: "array", items: ref("Preset") },
        timeRange: {
          type: "object",
          properties: {
            earliestAvailableAt: {
              type: ["string", "null"],
              format: "date-time",
            },
            latestAvailableAt: iso,
          },
        },
        links: ref("LinkMap"),
      },
    }),
    FilterValueOption: {
      type: "object",
      required: ["value", "label", "occurrences"],
      properties: {
        value: { type: ["string", "number", "boolean", "null"] },
        label: { type: "string" },
        occurrences: { type: "integer", minimum: 0 },
      },
    },
    FilterValuesResponse: envelope({
      type: "object",
      required: ["field", "data"],
      properties: {
        field: { type: "string", maxLength: 128 },
        data: { type: "array", items: ref("FilterValueOption") },
      },
    }),
    OverviewMetrics: {
      type: "object",
      description: "Aggregate analytics metrics for a time range.",
      properties: {
        views: { type: "integer" },
        sessions: { type: "integer" },
        visitors: { type: "integer" },
        bounces: { type: "integer" },
        bounceRate: { type: "number", minimum: 0, maximum: 1 },
        avgDurationMs: {
          type: "number",
          description: "Average session duration in milliseconds.",
        },
        viewsPerSession: { type: "number" },
        approximateVisitors: { type: "boolean" },
      },
    },
    AnalyticsOverviewResponse: envelope(ref("OverviewMetrics")),
    TimeseriesPoint: {
      type: "object",
      description: "One time bucket of analytics metrics.",
      properties: {
        start: iso,
        end: iso,
        views: { type: "integer" },
        sessions: { type: "integer" },
        visitors: { type: "integer" },
        events: { type: "integer" },
      },
    },
    AnalyticsTimeseriesResponse: listEnvelope(ref("TimeseriesPoint")),
    BreakdownRow: {
      type: "object",
      description: "One analytics breakdown row.",
      properties: {
        key: { type: "string" },
        label: { type: "string" },
        views: { type: "integer" },
        sessions: { type: "integer" },
        visitors: { type: "integer" },
        events: { type: "integer" },
      },
    },
    AnalyticsBreakdownResponse: listEnvelope(ref("BreakdownRow")),
    AnalyticsCrossBreakdownCell: {
      type: "object",
      description: "One cell in a two-dimensional analytics breakdown.",
      properties: {
        secondaryKey: {
          type: "string",
          description: "Machine-readable secondary dimension value.",
        },
        secondaryLabel: {
          type: "string",
          description: "Human-readable secondary dimension label.",
        },
        value: { type: "number", description: "Aggregated metric value." },
      },
    },
    AnalyticsCrossBreakdownRow: {
      type: "object",
      description: "One row in a two-dimensional analytics breakdown.",
      properties: {
        primaryKey: {
          type: "string",
          description: "Machine-readable primary dimension value.",
        },
        primaryLabel: {
          type: "string",
          description: "Human-readable primary dimension label.",
        },
        values: {
          type: "array",
          items: ref("AnalyticsCrossBreakdownCell"),
        },
      },
    },
    AnalyticsCrossBreakdownResponse: {
      allOf: [
        ref("SuccessEnvelope"),
        {
          type: "object",
          description: "Two-dimensional analytics breakdown.",
          properties: {
            data: {
              type: "array",
              items: ref("AnalyticsCrossBreakdownRow"),
            },
            meta: {
              allOf: [
                ref("Meta"),
                {
                  type: "object",
                  properties: {
                    primary: {
                      type: "string",
                      description: "Primary dimension.",
                    },
                    secondary: {
                      type: "string",
                      description: "Secondary dimension.",
                    },
                    metric: {
                      type: "string",
                      description: "Aggregated metric.",
                    },
                  },
                },
              ],
            },
          },
        },
      ],
    },
    AnalyticsExploreRequest: {
      type: "object",
      description: "Advanced multidimensional analytics query.",
      properties: {
        timeRange: ref("TimeRangeInput"),
        metrics: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          description:
            "Metrics to aggregate. Use analytics/schema to discover supported metrics.",
          items: { type: "string", maxLength: 80 },
        },
        dimensions: {
          type: "array",
          maxItems: 5,
          description:
            "Dimensions to group by. Use analytics/schema to discover supported dimensions.",
          items: { type: "string", maxLength: 120 },
        },
        filters: ref("FilterDocument"),
        orderBy: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string", maxLength: 120 },
              direction: { type: "string", enum: ["asc", "desc"] },
            },
          },
        },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
      },
    },
    AnalyticsCompareResponse: envelope({
      type: "object",
      description: "Period-over-period analytics comparison.",
      properties: {
        current: ref("OverviewMetrics"),
        previous: ref("OverviewMetrics"),
        change: {
          type: "object",
          description:
            "Relative changes as 0-based rates. Example: 0.12 means +12%. A zero previous value yields 0 when current is also zero, otherwise null.",
          additionalProperties: { type: ["number", "null"] },
        },
      },
    }),
    AnalyticsExploreRow: {
      type: "object",
      description: "One row returned by an analytics explore query.",
      additionalProperties: true,
    },
    AnalyticsExploreResponse: envelope({
      type: "object",
      description: "Advanced analytics query result.",
      properties: {
        rows: { type: "array", items: ref("AnalyticsExploreRow") },
        metrics: { type: "array", items: { type: "string" } },
        dimensions: { type: "array", items: { type: "string" } },
        filters: ref("FilterDocument"),
      },
    }),
    RetentionCohortsResponse: envelope({
      type: "object",
      description: "Visitor retention cohort response.",
      properties: {
        interval: {
          type: "string",
          enum: ["minute", "hour", "day", "week", "month"],
        },
        cohorts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              start: iso,
              size: { type: "integer", minimum: 0 },
              periods: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    index: { type: "integer", minimum: 0 },
                    visitors: { type: "integer", minimum: 0 },
                    rate: { type: "number", minimum: 0, maximum: 1 },
                  },
                },
              },
            },
          },
        },
      },
    }),
    EventsSummaryResponse: envelope({
      type: "object",
      description: "Summary of custom event activity.",
      required: ["events", "eventTypes", "sessions", "visitors"],
      properties: {
        events: {
          type: "integer",
          minimum: 0,
          description: "Total custom events.",
        },
        eventTypes: {
          type: "integer",
          minimum: 0,
          description: "Number of distinct event names.",
        },
        sessions: {
          type: "integer",
          minimum: 0,
          description: "Number of sessions with custom events.",
        },
        visitors: {
          type: "integer",
          minimum: 0,
          description: "Number of visitors with custom events.",
        },
        avgEventsPerSession: {
          type: "number",
          minimum: 0,
          description: "Average custom event count per session.",
        },
      },
    }),
    EventRecord: {
      type: "object",
      additionalProperties: true,
      properties: {
        id: uuid,
        eventName: { type: "string", maxLength: 120 },
        occurredAt: iso,
      },
    },
    EventListResponse: paginatedEnvelope(ref("EventRecord")),
    EventResponse: envelope(ref("EventRecord")),
    EventFieldDefinition: {
      type: "object",
      description: "Observed custom event payload field.",
      required: ["path", "valueTypes"],
      properties: {
        path: {
          type: "string",
          maxLength: 240,
          description: "Dot-notation path inside the event payload.",
        },
        valueTypes: {
          type: "array",
          description: "Observed JSON value types for this field.",
          items: {
            type: "string",
            enum: ["string", "number", "boolean", "null", "object", "array"],
          },
        },
        examples: {
          type: "array",
          description: "Example observed values.",
          items: {},
        },
      },
    },
    EventFieldDiscoveryItem: {
      type: "object",
      required: [
        "path",
        "valueType",
        "events",
        "occurrences",
        "firstSeenAt",
        "lastSeenAt",
        "exampleValue",
      ],
      properties: {
        path: { type: "string", maxLength: 240 },
        valueType: {
          type: "string",
          enum: ["string", "number", "boolean", "null", "object", "array"],
        },
        events: { type: "integer", minimum: 0 },
        occurrences: { type: "integer", minimum: 0 },
        firstSeenAt: { type: "integer", minimum: 0 },
        lastSeenAt: { type: "integer", minimum: 0 },
        exampleValue: { type: ["string", "number", "boolean", "null"] },
      },
    },
    EventFieldsResponse: envelope({
      type: "object",
      required: ["eventName", "fields"],
      properties: {
        eventName: { type: "string", maxLength: 120 },
        fields: { type: "array", items: ref("EventFieldDiscoveryItem") },
      },
    }),
    EventType: {
      type: "object",
      description: "Details and aggregate metrics for one custom event type.",
      required: ["name", "events", "sessions", "visitors"],
      properties: {
        name: {
          type: "string",
          maxLength: 120,
          description: "Event name.",
        },
        label: {
          type: "string",
          maxLength: 120,
          description: "Human-readable event label.",
        },
        events: {
          type: "integer",
          minimum: 0,
          description: "Total event count.",
        },
        sessions: {
          type: "integer",
          minimum: 0,
          description: "Number of sessions containing this event.",
        },
        visitors: {
          type: "integer",
          minimum: 0,
          description: "Number of visitors triggering this event.",
        },
        avgEventsPerSession: {
          type: "number",
          minimum: 0,
          description: "Average event count per session.",
        },
        firstSeenAt: {
          type: ["string", "null"],
          format: "date-time",
          description: "First observed time for this event type.",
        },
        lastSeenAt: {
          type: ["string", "null"],
          format: "date-time",
          description: "Last observed time for this event type.",
        },
        fields: {
          type: "array",
          description: "Observed payload fields for this event type.",
          items: ref("EventFieldDefinition"),
        },
        links: ref("LinkMap"),
      },
    },
    EventTypeResponse: envelope(
      ref("EventType"),
      "Response envelope for one custom event type.",
    ),
    EventSearchRequest: {
      type: "object",
      description:
        "Request for searching event records. Time range, filters, limit, and cursor are read only from this body.",
      properties: {
        timeRange: ref("TimeRangeInput"),
        filters: ref("FilterDocument"),
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
        cursor: { type: "string", maxLength: MAX_CURSOR_LENGTH },
      },
      additionalProperties: false,
    },
    Visitor: {
      type: "object",
      description: "Visitor resource.",
      additionalProperties: true,
      properties: {
        visitorId: { type: "string", maxLength: 160 },
        firstSeenAt: iso,
        lastSeenAt: iso,
        views: { type: "integer", minimum: 0 },
        sessions: { type: "integer", minimum: 0 },
        events: { type: "integer", minimum: 0 },
        links: ref("LinkMap"),
      },
    },
    VisitorListResponse: paginatedEnvelope(ref("Visitor")),
    VisitorResponse: envelope(ref("Visitor")),
    Session: {
      type: "object",
      description: "Session resource.",
      additionalProperties: true,
      properties: {
        sessionId: { type: "string", maxLength: 160 },
        visitorId: { type: "string", maxLength: 160 },
        startedAt: iso,
        endedAt: { type: ["string", "null"], format: "date-time" },
        views: { type: "integer", minimum: 0 },
        events: { type: "integer", minimum: 0 },
        links: ref("LinkMap"),
      },
    },
    SessionListResponse: paginatedEnvelope(ref("Session")),
    SessionResponse: envelope(ref("Session")),
    TeamUsageResponse: envelope({
      type: "object",
      description: "Usage information for the current team.",
      required: ["sites"],
      properties: {
        sites: { type: "integer", minimum: 0 },
      },
    }),
    PerformanceSummaryResponse: envelope({
      type: "object",
      description:
        "Core Web Vitals summary in milliseconds for TTFB/FCP/LCP/INP and unitless CLS.",
      additionalProperties: true,
    }),
    PerformanceMetricPoint: {
      type: "object",
      description: "Performance metric point.",
      additionalProperties: true,
      properties: {
        start: iso,
        end: iso,
        ttfb: {
          type: "number",
          description: "Time to first byte in milliseconds.",
        },
        fcp: {
          type: "number",
          description: "First contentful paint in milliseconds.",
        },
        lcp: {
          type: "number",
          description: "Largest contentful paint in milliseconds.",
        },
        cls: { type: "number", description: "Cumulative layout shift." },
        inp: {
          type: "number",
          description: "Interaction to next paint in milliseconds.",
        },
      },
    },
    PerformanceTimeseriesResponse: listEnvelope(ref("PerformanceMetricPoint")),
    PerformanceBreakdownRow: {
      type: "object",
      description: "Performance breakdown row.",
      additionalProperties: true,
      properties: {
        key: { type: "string" },
        label: { type: "string" },
        ttfb: { type: "number" },
        fcp: { type: "number" },
        lcp: { type: "number" },
        cls: { type: "number" },
        inp: { type: "number" },
      },
    },
    PerformanceBreakdownResponse: listEnvelope(ref("PerformanceBreakdownRow")),
    FunnelStepInput: {
      type: "object",
      description: "One step in a funnel definition.",
      required: ["type", "value"],
      properties: {
        type: {
          type: "string",
          enum: ["pageview", "event"],
          description:
            "Step matching type. pageview matches a page path; event matches a custom event name.",
        },
        value: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Page path or event name to match.",
        },
        label: {
          type: "string",
          maxLength: 120,
          description: "Optional display label.",
        },
      },
      additionalProperties: false,
    },
    FunnelCreateInput: {
      type: "object",
      description: "Input for creating a saved funnel.",
      required: ["name", "steps"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Human-readable funnel name.",
        },
        steps: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          items: ref("FunnelStepInput"),
        },
      },
      additionalProperties: false,
    },
    FunnelUpdateInput: {
      type: "object",
      description: "Partial update for a saved funnel.",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 },
        steps: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          items: ref("FunnelStepInput"),
        },
      },
      additionalProperties: false,
    },
    FunnelAnalysisRequest: {
      type: "object",
      description:
        "Request for ad-hoc funnel analysis. Use query parameters (from, to, preset, timeZone) for time range.",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          items: ref("FunnelStepInput"),
        },
      },
      additionalProperties: false,
    },
    FunnelStep: {
      type: "object",
      description: "One saved funnel step.",
      required: ["type", "value"],
      properties: {
        type: { type: "string", enum: ["pageview", "event"] },
        value: { type: "string", maxLength: 500 },
        label: { type: "string", maxLength: 120 },
      },
    },
    Funnel: {
      type: "object",
      description: "Saved funnel definition.",
      required: ["id", "siteId", "name", "steps", "createdAt", "updatedAt"],
      properties: {
        id: uuid,
        siteId: uuid,
        name: { type: "string", maxLength: 200 },
        steps: { type: "array", items: ref("FunnelStep") },
        createdAt: iso,
        updatedAt: iso,
        links: ref("LinkMap"),
      },
    },
    FunnelResponse: envelope(ref("Funnel")),
    FunnelListResponse: listEnvelope(ref("Funnel")),
    FunnelAnalysisStep: {
      type: "object",
      description: "Funnel analysis metrics for one step.",
      properties: {
        index: { type: "integer", minimum: 0 },
        label: { type: "string" },
        type: { type: "string", enum: ["pageview", "event"] },
        sessions: { type: "integer", minimum: 0 },
        visitors: { type: "integer", minimum: 0 },
        conversionRate: { type: "number" },
        stepConversionRate: { type: "number" },
        dropOffSessions: { type: "integer", minimum: 0 },
        dropOffRate: { type: "number" },
      },
    },
    FunnelAnalysisSummary: {
      type: "object",
      properties: {
        totalSessions: { type: "integer", minimum: 0 },
        convertedSessions: { type: "integer", minimum: 0 },
        totalVisitors: { type: "integer", minimum: 0 },
        convertedVisitors: { type: "integer", minimum: 0 },
        overallConversionRate: { type: "number" },
        largestDropOffStepIndex: { type: ["integer", "null"] },
      },
    },
    FunnelAnalysis: {
      type: "object",
      description: "Funnel analysis result.",
      properties: {
        steps: { type: "array", items: ref("FunnelAnalysisStep") },
        summary: ref("FunnelAnalysisSummary"),
      },
    },
    FunnelAnalysisResponse: envelope(ref("FunnelAnalysis")),
    SavedFunnelAnalysisResponse: envelope({
      type: "object",
      description: "Saved funnel with current analysis result.",
      properties: {
        funnel: ref("Funnel"),
        analysis: ref("FunnelAnalysis"),
      },
    }),
    RealtimeEventListResponse: listEnvelope(ref("EventRecord")),
    RealtimeSessionListResponse: listEnvelope(ref("Session")),
    ActiveVisitorsResponse: envelope({
      type: "object",
      required: ["activeVisitors"],
      properties: {
        activeVisitors: { type: "integer", minimum: 0 },
      },
    }),
    RealtimeSnapshotResponse: envelope({
      type: "object",
      properties: {
        activeVisitors: { type: "integer" },
        events: { type: "array", items: ref("EventRecord") },
        sessions: { type: "array", items: ref("Session") },
      },
    }),
    BatchRequest: {
      type: "object",
      required: ["requests"],
      properties: {
        requests: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            required: ["id", "method", "path"],
            properties: {
              id: { type: "string", maxLength: 80 },
              method: { type: "string", enum: ["GET"] },
              path: { type: "string", maxLength: 2048 },
              query: {
                type: "object",
                additionalProperties: { type: "string", maxLength: 500 },
              },
            },
          },
        },
      },
    },
    BatchResponse: envelope({
      type: "object",
      properties: {
        responses: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              status: { type: "integer" },
              body: {
                oneOf: [
                  ref("SuccessEnvelope"),
                  ref("ListEnvelope"),
                  ref("ErrorResponse"),
                  { type: "null" },
                ],
              },
            },
          },
        },
      },
    }),
    HealthBindings: {
      type: "object",
      description:
        "Boolean readiness flags for required and optional Cloudflare runtime bindings. Never exposes secret values.",
      required: [
        "d1",
        "durableObject",
        "kv",
        "secret",
        "taskRunner",
        "r2Archive",
      ],
      additionalProperties: false,
      properties: {
        d1: {
          type: "boolean",
          description:
            "Whether the required D1 database binding (DB) is present.",
        },
        durableObject: {
          type: "boolean",
          description:
            "Whether the required ingest Durable Object binding (INGEST_DO) is present.",
        },
        kv: {
          type: "boolean",
          description:
            "Whether the required site settings KV namespace binding (SITE_SETTINGS_KV) is present.",
        },
        secret: {
          type: "boolean",
          description:
            "Whether a non-empty root secret (MAIN_SECRET or legacy DAILY_SALT_SECRET) is configured. Boolean readiness only; secret values are never returned.",
        },
        taskRunner: {
          type: "boolean",
          description:
            "Whether the optional background task runner Durable Object binding (TASK_RUNNER_DO) is present.",
        },
        r2Archive: {
          type: "boolean",
          description:
            "Whether the optional R2 archive bucket binding (ARCHIVE_BUCKET) is present.",
        },
      },
    },
    HealthResponse: {
      type: "object",
      description:
        "Service health readiness response returned with HTTP 200 when all required bindings and root secret are configured or demo mode is active.",
      required: ["ok", "service", "now", "bindings"],
      additionalProperties: false,
      properties: {
        ok: {
          type: "boolean",
          enum: [true],
          description: "Always true when the service is ready.",
        },
        service: {
          type: "string",
          enum: ["insightflare"],
          description: "Service identifier.",
        },
        now: {
          ...iso,
          description: "Current server timestamp in UTC (ISO 8601).",
        },
        bindings: ref("HealthBindings"),
      },
    },
    HealthUnavailableResponse: {
      type: "object",
      description:
        "Service health readiness response returned with HTTP 503 when one or more required bindings or the root secret are missing.",
      required: ["ok", "service", "now", "bindings"],
      additionalProperties: false,
      properties: {
        ok: {
          type: "boolean",
          enum: [false],
          description: "Always false when the service is not ready.",
        },
        service: {
          type: "string",
          enum: ["insightflare"],
          description: "Service identifier.",
        },
        now: {
          ...iso,
          description: "Current server timestamp in UTC (ISO 8601).",
        },
        bindings: ref("HealthBindings"),
      },
    },
  };
}

function buildPaths(): OpenAPISpec["paths"] {
  const siteParam = parameterRef("SiteIdPathParam");
  const dimensionParam = parameterRef("DimensionPathParam");
  const eventNameParam = parameterRef("EventNamePathParam");
  const eventIdParam = parameterRef("EventIdPathParam");
  const visitorIdParam = parameterRef("VisitorIdPathParam");
  const sessionIdParam = parameterRef("SessionIdPathParam");
  const funnelIdParam = parameterRef("FunnelIdPathParam");

  return {
    "/healthz": {
      get: {
        operationId: "getHealth",
        summary: "Health check",
        description:
          "Returns service readiness and non-secret Cloudflare binding availability. Returns HTTP 200 with ok=true when required bindings (DB, INGEST_DO, SITE_SETTINGS_KV) and a root secret are configured (or in demo mode), and HTTP 503 with ok=false when any required dependency is missing. No authentication required.",
        tags: ["Health"],
        security: [],
        "x-required-scopes": [],
        responses: {
          "200": response(
            "Service is ready",
            "HealthResponse",
            healthReadyExample,
          ),
          "503": response(
            "Service is not ready because one or more required bindings or the root secret are missing",
            "HealthUnavailableResponse",
            healthUnavailableExample,
          ),
          ...errorResponses("500"),
        },
      },
    },
    "/api/v1": {
      get: op({
        operationId: "getApiRoot",
        summary: "API root discovery",
        description:
          "Returns stable machine-readable discovery links. No authentication required.",
        tags: ["Discovery"],
        security: [],
        responses: {
          "200": ok("RootDiscoveryResponse"),
          ...errorResponses("400", "500"),
        },
      }),
    },
    "/api/v1/token": {
      get: op({
        operationId: "getToken",
        summary: "Inspect current token",
        description:
          "Returns non-secret metadata, scopes, team, and site access for the current bearer token.",
        tags: ["Token"],
        responses: { "200": ok("TokenResponse"), ...errorResponses("401") },
      }),
    },
    "/api/v1/token/check": {
      post: op({
        operationId: "checkToken",
        summary: "Check token permissions",
        description:
          "Checks whether the current token has requested scope and optional site permissions.",
        tags: ["Token"],
        requestBody: requestBody("TokenCheckRequest"),
        responses: {
          "200": ok("TokenCheckResponse"),
          ...errorResponses("400", "401"),
        },
      }),
    },
    "/api/v1/capabilities": {
      get: op({
        operationId: "getCapabilities",
        summary: "Get runtime capabilities",
        description:
          "Returns features and limits available to the current token.",
        tags: ["Discovery"],
        responses: {
          "200": ok("CapabilitiesResponse"),
          ...errorResponses("401"),
        },
      }),
    },
    "/api/v1/team": {
      get: op({
        operationId: "getTeam",
        summary: "Get current team",
        description: "Returns the team associated with the current token.",
        tags: ["Team"],
        responses: { "200": ok("TeamResponse"), ...errorResponses("401") },
      }),
    },
    "/api/v1/team/usage": {
      get: op({
        operationId: "getTeamUsage",
        summary: "Get team usage",
        description: "Returns usage information for the current team.",
        tags: ["Team"],
        responses: {
          "200": ok("TeamUsageResponse"),
          ...errorResponses("401"),
        },
      }),
    },
    "/api/v1/team/analytics/overview": {
      get: op({
        operationId: "getTeamAnalyticsOverview",
        summary: "Get team analytics overview",
        description:
          "Aggregates analytics over sites accessible to the current token.",
        tags: ["Analytics"],
        parameters: [...timeParams(), filterParam(), metricParam()],
        responses: {
          "200": ok("AnalyticsOverviewResponse"),
          ...errorResponses("400", "401", "403"),
        },
      }),
    },
    "/api/v1/team/analytics/timeseries": {
      get: op({
        operationId: "getTeamAnalyticsTimeseries",
        summary: "Get team analytics time series",
        description: "Returns time-bucketed analytics over accessible sites.",
        tags: ["Analytics"],
        parameters: [...timeParams(true), filterParam(), metricParam()],
        responses: {
          "200": ok("AnalyticsTimeseriesResponse"),
          ...errorResponses("400", "401", "403"),
        },
      }),
    },
    "/api/v1/team/analytics/sites": {
      get: op({
        operationId: "getTeamAnalyticsSites",
        summary: "Get team analytics by site",
        description: "Breaks down team analytics by accessible site.",
        tags: ["Analytics"],
        parameters: [...timeParams(), metricParam()],
        responses: {
          "200": ok("AnalyticsBreakdownResponse"),
          ...errorResponses("400", "401", "403"),
        },
      }),
    },
    "/api/v1/team/analytics/breakdowns/{dimension}": {
      parameters: [dimensionParam],
      get: op({
        operationId: "getTeamAnalyticsBreakdown",
        summary: "Get team analytics breakdown",
        description: "Breaks down team analytics by a stable dimension.",
        tags: ["Analytics"],
        parameters: [
          ...timeParams(),
          filterParam(),
          metricParam(),
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 1000 },
            "Maximum rows.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsBreakdownResponse"),
          ...errorResponses("400", "401", "403"),
        },
      }),
    },
    "/api/v1/sites": {
      get: op({
        operationId: "listSites",
        summary: "List sites",
        description: "Returns sites accessible to the current token.",
        tags: ["Sites"],
        responses: {
          "200": ok("SiteListResponse"),
          ...errorResponses("401", "403"),
        },
      }),
      post: op({
        operationId: "createSite",
        summary: "Create site",
        description: "Creates a site in the token's team.",
        tags: ["Sites"],
        requestBody: requestBody("SiteCreateInput"),
        responses: {
          "201": ok("SiteResponse", "Created site"),
          ...errorResponses("400", "401", "403", "409"),
        },
      }),
    },
    "/api/v1/sites/{siteId}": {
      parameters: [siteParam],
      get: op({
        operationId: "getSite",
        summary: "Get site",
        description: "Returns a site by ID.",
        tags: ["Sites"],
        responses: {
          "200": ok("SiteResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
      patch: op({
        operationId: "updateSite",
        summary: "Update site",
        description: "Updates site metadata.",
        tags: ["Sites"],
        requestBody: requestBody("SiteUpdateInput"),
        responses: {
          "200": ok("SiteResponse"),
          ...errorResponses("400", "401", "403", "404", "409"),
        },
      }),
      delete: op({
        operationId: "deleteSite",
        summary: "Delete site",
        description: "Deletes a site and associated analytics data.",
        tags: ["Sites"],
        responses: {
          "204": { description: "No Content" },
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/tracking": {
      parameters: [siteParam],
      get: op({
        operationId: "getTrackingSettings",
        summary: "Get tracking settings",
        description: "Returns tracking settings.",
        tags: ["Settings"],
        responses: {
          "200": ok("TrackingSettingsResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
      patch: op({
        operationId: "updateTrackingSettings",
        summary: "Update tracking settings",
        description: "Updates tracking settings.",
        tags: ["Settings"],
        requestBody: requestBody("TrackingSettings"),
        responses: {
          "200": ok("TrackingSettingsResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/tracking/script": {
      parameters: [siteParam],
      get: op({
        operationId: "getTrackingScript",
        summary: "Get tracking script",
        description: "Returns the script URL and HTML snippet.",
        tags: ["Settings"],
        responses: {
          "200": ok("TrackingScriptResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/privacy": {
      parameters: [siteParam],
      get: op({
        operationId: "getPrivacySettings",
        summary: "Get privacy settings",
        description: "Returns privacy settings.",
        tags: ["Settings"],
        responses: {
          "200": ok("PrivacySettingsResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
      patch: op({
        operationId: "updatePrivacySettings",
        summary: "Update privacy settings",
        description: "Updates privacy settings.",
        tags: ["Settings"],
        requestBody: requestBody("UpdatePrivacySettingsRequest"),
        responses: {
          "200": ok("PrivacySettingsResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/sharing": {
      parameters: [siteParam],
      get: op({
        operationId: "getSharingSettings",
        summary: "Get sharing settings",
        description: "Returns sharing settings.",
        tags: ["Settings"],
        responses: {
          "200": ok("SharingSettingsResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
      patch: op({
        operationId: "updateSharingSettings",
        summary: "Update sharing settings",
        description: "Updates sharing settings.",
        tags: ["Settings"],
        requestBody: requestBody("SharingSettings"),
        responses: {
          "200": ok("SharingSettingsResponse"),
          ...errorResponses("400", "401", "403", "404", "409"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/schema": {
      parameters: [siteParam],
      get: op({
        operationId: "getAnalyticsSchema",
        summary: "Get analytics schema",
        description:
          "Returns metrics, dimensions, filters, operators, intervals, and presets.",
        tags: ["Analytics"],
        responses: {
          "200": ok("AnalyticsSchemaResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/overview": {
      parameters: [siteParam],
      get: op({
        operationId: "getAnalyticsOverview",
        summary: "Get analytics overview",
        description: "Returns aggregate analytics metrics.",
        tags: ["Analytics"],
        parameters: [...timeParams(), filterParam(), metricParam()],
        responses: {
          "200": ok("AnalyticsOverviewResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/timeseries": {
      parameters: [siteParam],
      get: op({
        operationId: "getAnalyticsTimeseries",
        summary: "Get analytics time series",
        description: "Returns time-bucketed analytics metrics.",
        tags: ["Analytics"],
        parameters: [...timeParams(true), filterParam(), metricParam()],
        responses: {
          "200": ok("AnalyticsTimeseriesResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/filter-values": {
      parameters: [siteParam],
      get: op({
        operationId: "getAnalyticsFilterValues",
        summary: "Search canonical filter values",
        description:
          "Returns candidate values for one canonical analytics filter field. The current field's own condition is excluded before candidate values are calculated.",
        tags: ["Analytics"],
        parameters: [
          ...timeParams(),
          filterParam(),
          queryParam(
            "field",
            { type: "string", maxLength: 128 },
            "Canonical filter field ID.",
          ),
          queryParam(
            "search",
            { type: "string", maxLength: 160 },
            "Case-insensitive candidate value search text.",
          ),
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 500, default: 50 },
            "Maximum candidate values.",
          ),
        ],
        responses: {
          "200": ok("FilterValuesResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/breakdowns/{dimension}": {
      parameters: [siteParam, dimensionParam],
      get: op({
        operationId: "getAnalyticsBreakdown",
        summary: "Get analytics breakdown",
        description: "Returns a metric breakdown by dimension.",
        tags: ["Analytics"],
        parameters: [
          ...timeParams(),
          filterParam(),
          metricParam(),
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 1000, default: 20 },
            "Maximum rows.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsBreakdownResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/cross-breakdowns": {
      parameters: [siteParam],
      get: op({
        operationId: "getAnalyticsCrossBreakdown",
        summary: "Get analytics cross breakdown",
        description:
          "Returns a two-dimensional analytics breakdown. Supports page, referrer, UTM, client, and geo dimensions. Session and event dimensions are not supported.",
        tags: ["Analytics"],
        parameters: [
          ...timeParams(),
          filterParam(),
          queryParam(
            "primary",
            { type: "string", maxLength: 120 },
            "Primary dimension (e.g. client.browser, geo.country, page.path).",
          ),
          queryParam(
            "secondary",
            { type: "string", maxLength: 120 },
            "Secondary dimension (must differ from primary).",
          ),
          queryParam(
            "metric",
            { type: "string", maxLength: 80 },
            "Metric to aggregate.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsCrossBreakdownResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/compare": {
      parameters: [siteParam],
      get: op({
        operationId: "compareAnalytics",
        summary: "Compare analytics",
        description:
          "Compares analytics with the immediately preceding equal-width time window.",
        tags: ["Analytics"],
        parameters: [
          ...timeParams(),
          filterParam(),
          queryParam(
            "compare",
            {
              type: "string",
              enum: ["previous_period"],
              default: "previous_period",
            },
            "Comparison mode. Only previous_period is supported.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsCompareResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/explore": {
      parameters: [siteParam],
      post: op({
        operationId: "exploreAnalytics",
        summary: "Explore analytics",
        description:
          "Runs an advanced multidimensional query using the canonical FilterDocument AST from the request body.",
        tags: ["Analytics"],
        requestBody: requestBody("AnalyticsExploreRequest"),
        responses: {
          "200": ok("AnalyticsExploreResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/analytics/retention/cohorts": {
      parameters: [siteParam],
      get: op({
        operationId: "getRetentionCohorts",
        summary: "Get retention cohorts",
        description: "Returns visitor retention cohorts.",
        tags: ["Analytics"],
        parameters: [...timeParams(true), filterParam()],
        responses: {
          "200": ok("RetentionCohortsResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/event-types": {
      parameters: [siteParam],
      get: op({
        operationId: "listEventTypes",
        summary: "List event types",
        description: "Lists custom event types.",
        tags: ["Events"],
        parameters: [
          ...timeParams(),
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 1000 },
            "Maximum rows.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsBreakdownResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/event-types/{eventName}": {
      parameters: [siteParam, eventNameParam],
      get: op({
        operationId: "getEventType",
        summary: "Get event type",
        description: "Returns details for one event type.",
        tags: ["Events"],
        parameters: timeParams(true),
        responses: {
          "200": ok("EventTypeResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/events": {
      parameters: [siteParam],
      get: op({
        operationId: "listEvents",
        summary: "List events",
        description: "Lists event records with cursor pagination.",
        tags: ["Events"],
        parameters: [
          ...timeParams(),
          filterParam(),
          ...cursorParams(),
          sortParam(),
          queryParam(
            "eventName",
            { type: "string", maxLength: 120 },
            "Event name filter.",
          ),
        ],
        responses: {
          "200": ok("EventListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/events/summary": {
      parameters: [siteParam],
      get: op({
        operationId: "getEventsSummary",
        summary: "Get events summary",
        description: "Returns event summary metrics.",
        tags: ["Events"],
        parameters: [...timeParams(), filterParam()],
        responses: {
          "200": ok("EventsSummaryResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/events/timeseries": {
      parameters: [siteParam],
      get: op({
        operationId: "getEventsTimeseries",
        summary: "Get events time series",
        description: "Returns event counts over time.",
        tags: ["Events"],
        parameters: [
          ...timeParams(true),
          filterParam(),
          queryParam(
            "eventName",
            { type: "string", maxLength: 120 },
            "Event name filter.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsTimeseriesResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/events/search": {
      parameters: [siteParam],
      post: op({
        operationId: "searchEvents",
        summary: "Search events",
        description:
          "Searches events using the canonical FilterDocument AST from the request body. Express event names with an event.name condition and payload fields with event-payload JSON Pointer targets.",
        tags: ["Events"],
        requestBody: requestBody("EventSearchRequest"),
        responses: {
          "200": ok("EventListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/events/{eventId}": {
      parameters: [siteParam, eventIdParam],
      get: op({
        operationId: "getEvent",
        summary: "Get event",
        description: "Returns one event record.",
        tags: ["Events"],
        responses: {
          "200": ok("EventResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/event-fields/values": {
      parameters: [siteParam],
      get: op({
        operationId: "getEventFieldValues",
        summary: "Get event field values",
        description: "Returns observed values for an event field.",
        tags: ["Events"],
        parameters: [
          ...timeParams(),
          queryParam(
            "eventName",
            { type: "string", maxLength: 120 },
            "Event name.",
          ),
          queryParam(
            "fieldPath",
            { type: "string", maxLength: 240 },
            "Field path.",
          ),
          queryParam(
            "fieldValueType",
            {
              type: "string",
              enum: ["string", "number", "boolean", "null", "object", "array"],
            },
            "Expected value type for the field.",
          ),
          queryParam(
            "search",
            { type: "string", maxLength: 160 },
            "Search text.",
          ),
        ],
        responses: {
          "200": ok("AnalyticsBreakdownResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/event-fields": {
      parameters: [siteParam],
      get: op({
        operationId: "getEventFields",
        summary: "Discover dynamic event JSON fields",
        description:
          "Returns observed JSON pointer paths and scalar types for one custom event name.",
        tags: ["Events"],
        parameters: [
          ...timeParams(),
          filterParam(),
          queryParam(
            "eventName",
            { type: "string", maxLength: 120 },
            "Event name.",
          ),
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 200, default: 100 },
            "Maximum discovered fields.",
          ),
        ],
        responses: {
          "200": ok("EventFieldsResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/visitors": {
      parameters: [siteParam],
      get: op({
        operationId: "listVisitors",
        summary: "List visitors",
        description: "Lists visitors with cursor pagination.",
        tags: ["Visitors"],
        parameters: [
          ...timeParams(),
          filterParam(),
          ...cursorParams(),
          sortParam(),
          queryParam(
            "search",
            { type: "string", maxLength: 160 },
            "Search text.",
          ),
        ],
        responses: {
          "200": ok("VisitorListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/visitors/{visitorId}": {
      parameters: [siteParam, visitorIdParam],
      get: op({
        operationId: "getVisitor",
        summary: "Get visitor",
        description: "Returns one visitor.",
        tags: ["Visitors"],
        responses: {
          "200": ok("VisitorResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/visitors/{visitorId}/sessions": {
      parameters: [siteParam, visitorIdParam],
      get: op({
        operationId: "listVisitorSessions",
        summary: "List visitor sessions",
        description: "Lists sessions for a visitor.",
        tags: ["Visitors"],
        parameters: [...timeParams(), ...cursorParams()],
        responses: {
          "200": ok("SessionListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/visitors/{visitorId}/events": {
      parameters: [siteParam, visitorIdParam],
      get: op({
        operationId: "listVisitorEvents",
        summary: "List visitor events",
        description: "Lists events for a visitor.",
        tags: ["Visitors"],
        parameters: [...timeParams(), ...cursorParams()],
        responses: {
          "200": ok("EventListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/sessions": {
      parameters: [siteParam],
      get: op({
        operationId: "listSessions",
        summary: "List sessions",
        description: "Lists sessions with cursor pagination.",
        tags: ["Sessions"],
        parameters: [
          ...timeParams(),
          filterParam(),
          ...cursorParams(),
          sortParam(),
          queryParam(
            "search",
            { type: "string", maxLength: 160 },
            "Search text.",
          ),
        ],
        responses: {
          "200": ok("SessionListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/sessions/{sessionId}": {
      parameters: [siteParam, sessionIdParam],
      get: op({
        operationId: "getSession",
        summary: "Get session",
        description: "Returns one session.",
        tags: ["Sessions"],
        responses: {
          "200": ok("SessionResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/sessions/{sessionId}/events": {
      parameters: [siteParam, sessionIdParam],
      get: op({
        operationId: "listSessionEvents",
        summary: "List session events",
        description: "Lists events for a session.",
        tags: ["Sessions"],
        parameters: [...timeParams(), ...cursorParams()],
        responses: {
          "200": ok("EventListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/funnels": {
      parameters: [siteParam],
      get: op({
        operationId: "listFunnels",
        summary: "List funnels",
        description: "Lists saved funnels.",
        tags: ["Funnels"],
        parameters: timeParams(),
        responses: {
          "200": ok("FunnelListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
      post: op({
        operationId: "createFunnel",
        summary: "Create funnel",
        description: "Creates a saved funnel.",
        tags: ["Funnels"],
        requestBody: requestBody("FunnelCreateInput"),
        responses: {
          "201": ok("FunnelResponse", "Created funnel"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/funnels/analysis": {
      parameters: [siteParam, ...timeParams()],
      post: op({
        operationId: "analyzeFunnel",
        summary: "Analyze funnel",
        description: "Runs ad-hoc funnel analysis.",
        tags: ["Funnels"],
        requestBody: requestBody("FunnelAnalysisRequest"),
        responses: {
          "200": ok("FunnelAnalysisResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/funnels/{funnelId}": {
      parameters: [siteParam, funnelIdParam],
      get: op({
        operationId: "getFunnel",
        summary: "Get funnel",
        description: "Returns one saved funnel.",
        tags: ["Funnels"],
        responses: {
          "200": ok("FunnelResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
      patch: op({
        operationId: "updateFunnel",
        summary: "Update funnel",
        description: "Updates one saved funnel.",
        tags: ["Funnels"],
        requestBody: requestBody("FunnelUpdateInput"),
        responses: {
          "200": ok("FunnelResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
      delete: op({
        operationId: "deleteFunnel",
        summary: "Delete funnel",
        description: "Deletes one saved funnel.",
        tags: ["Funnels"],
        responses: {
          "204": { description: "No Content" },
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/funnels/{funnelId}/analysis": {
      parameters: [siteParam, funnelIdParam],
      get: op({
        operationId: "getFunnelAnalysis",
        summary: "Get funnel analysis",
        description: "Runs analysis for a saved funnel.",
        tags: ["Funnels"],
        parameters: timeParams(),
        responses: {
          "200": ok("SavedFunnelAnalysisResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/performance/summary": {
      parameters: [siteParam],
      get: op({
        operationId: "getPerformanceSummary",
        summary: "Get performance summary",
        description:
          "Returns Core Web Vitals summary in milliseconds except CLS.",
        tags: ["Performance"],
        parameters: [...timeParams(), filterParam()],
        responses: {
          "200": ok("PerformanceSummaryResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/performance/timeseries": {
      parameters: [siteParam],
      get: op({
        operationId: "getPerformanceTimeseries",
        summary: "Get performance time series",
        description: "Returns Core Web Vitals over time.",
        tags: ["Performance"],
        parameters: [...timeParams(true), filterParam()],
        responses: {
          "200": ok("PerformanceTimeseriesResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/performance/breakdowns/{dimension}": {
      parameters: [siteParam, dimensionParam],
      get: op({
        operationId: "getPerformanceBreakdown",
        summary: "Get performance breakdown",
        description: "Breaks down Core Web Vitals by dimension.",
        tags: ["Performance"],
        parameters: [
          ...timeParams(),
          filterParam(),
          queryParam(
            "metric",
            { type: "string", enum: ["ttfb", "fcp", "lcp", "cls", "inp"] },
            "Performance metric.",
          ),
        ],
        responses: {
          "200": ok("PerformanceBreakdownResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/realtime/active-visitors": {
      parameters: [siteParam],
      get: op({
        operationId: "getRealtimeActiveVisitors",
        summary: "Get active visitors",
        description: "Returns the current active visitor count.",
        tags: ["Realtime"],
        responses: {
          "200": ok("ActiveVisitorsResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/realtime/events": {
      parameters: [siteParam],
      get: op({
        operationId: "getRealtimeEvents",
        summary: "Get realtime events",
        description: "Returns recent realtime events.",
        tags: ["Realtime"],
        parameters: [
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 1000 },
            "Maximum events.",
          ),
        ],
        responses: {
          "200": ok("RealtimeEventListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/realtime/sessions": {
      parameters: [siteParam],
      get: op({
        operationId: "getRealtimeSessions",
        summary: "Get realtime sessions",
        description: "Returns recent realtime sessions.",
        tags: ["Realtime"],
        parameters: [
          queryParam(
            "limit",
            { type: "integer", minimum: 1, maximum: 1000 },
            "Maximum sessions.",
          ),
        ],
        responses: {
          "200": ok("RealtimeSessionListResponse"),
          ...errorResponses("400", "401", "403", "404"),
        },
      }),
    },
    "/api/v1/sites/{siteId}/realtime/snapshot": {
      parameters: [siteParam],
      get: op({
        operationId: "getRealtimeSnapshot",
        summary: "Get realtime snapshot",
        description:
          "Returns active visitors, recent events, and recent sessions.",
        tags: ["Realtime"],
        responses: {
          "200": ok("RealtimeSnapshotResponse"),
          ...errorResponses("401", "403", "404"),
        },
      }),
    },
    "/api/v1/batch": {
      post: op({
        operationId: "batch",
        summary: "Execute global batch",
        description: "Executes up to 20 GET subrequests under /api/v1.",
        tags: ["Batch"],
        requestBody: requestBody("BatchRequest"),
        responses: {
          "200": ok("BatchResponse"),
          ...errorResponses("400", "401"),
        },
      }),
    },
  };
}

function responseExampleFor(schemaName: string | null, operationId: string) {
  const operationExamples: Record<string, unknown> = {
    getTeamAnalyticsSites: list(
      [
        {
          key: sampleSiteId,
          label: "Example Blog",
          views: 5200,
          sessions: 3200,
          visitors: 2600,
        },
        {
          key: "550e8400-e29b-41d4-a716-446655440010",
          label: "Docs Site",
          views: 3100,
          sessions: 1900,
          visitors: 1500,
        },
      ],
      { timeRange: sampleTimeRange },
    ),
    listEventTypes: list(
      [
        {
          key: "signup",
          label: "Signup",
          events: 450,
          sessions: 210,
          visitors: 190,
        },
        {
          key: "purchase",
          label: "Purchase",
          events: 80,
          sessions: 70,
          visitors: 65,
        },
      ],
      { timeRange: sampleTimeRange },
    ),
    getEventType: success({
      name: "signup",
      label: "Signup",
      events: 450,
      sessions: 210,
      visitors: 190,
      avgEventsPerSession: 2.14,
      firstSeenAt: "2026-01-01T00:00:00Z",
      lastSeenAt: sampleGeneratedAt,
      fields: [
        { path: "plan", valueTypes: ["string"], examples: ["free", "pro"] },
        {
          path: "source",
          valueTypes: ["string"],
          examples: ["pricing_page", "header_cta"],
        },
      ],
      links: {
        events: `/api/v1/sites/${sampleSiteId}/events?eventName=signup`,
        fieldValues: `/api/v1/sites/${sampleSiteId}/event-fields/values?eventName=signup`,
      },
    }),
  };
  const examples: Record<string, unknown> = {
    HealthResponse: healthReadyExample,
    HealthUnavailableResponse: healthUnavailableExample,
    RootDiscoveryResponse: success({
      version: getAppVersion(),
      service: "InsightFlare Analytics API",
      links: {
        self: "/api/v1",
        openapi: "/.well-known/openapi.json",
        skills: "/.well-known/skills.json",
        token: "/api/v1/token",
        capabilities: "/api/v1/capabilities",
        sites: "/api/v1/sites",
      },
    }),
    TokenResponse: success({
      id: sampleTokenId,
      name: "Production API key",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
      expiresAt: null,
      lastUsedAt: sampleGeneratedAt,
      team: { id: sampleTeamId, name: "Example Team" },
      scopes: ["site:read", "site_config:read", "analytics:read"],
      siteAccess: { mode: "all", siteIds: [] },
    }),
    TokenCheckResponse: success({
      checks: [
        { scope: "analytics:read", siteId: sampleSiteId, allowed: true },
      ],
    }),
    CapabilitiesResponse: success({
      apiVersion: getAppVersion(),
      features: {
        sites: true,
        tracking: true,
        privacy: true,
        sharing: true,
        analytics: true,
        events: true,
        visitors: true,
        sessions: true,
        funnels: true,
        performance: true,
        realtime: true,
        exports: false,
        batch: true,
      },
      limits: {
        batchMaxRequests: 50,
        defaultTimeRangeDays: 7,
        maxTimeRangeDays: 365,
        defaultPageLimit: 100,
        maxPageLimit: 1000,
      },
      links: {
        token: "/api/v1/token",
        sites: "/api/v1/sites",
        batch: "/api/v1/batch",
      },
    }),
    TeamResponse: success({
      id: sampleTeamId,
      name: "Example Team",
      createdAt: "2026-01-01T00:00:00Z",
      links: {
        usage: "/api/v1/team/usage",
        sites: "/api/v1/sites",
        analyticsOverview: "/api/v1/team/analytics/overview",
      },
    }),
    TeamUsageResponse: success({ sites: 3 }),
    SiteResponse: success(siteExample),
    SiteListResponse: list([siteExample]),
    TrackingSettingsResponse: success({
      trackPageviews: true,
      trackQuery: false,
      trackHash: true,
      trackCustomEvents: true,
      trackEngagement: true,
      trackWebVitals: true,
      autoTrackOutboundLinks: true,
      trackingStrength: "smart",
      allowedDomains: ["example.com"],
      excludedPaths: ["/admin"],
    }),
    TrackingScriptResponse: success({
      siteId: sampleSiteId,
      src: "https://insight.ravelloh.com/script.js?siteId=550e8400-e29b-41d4-a716-446655440000",
      snippet:
        '<script async src="https://insight.ravelloh.com/script.js?siteId=550e8400-e29b-41d4-a716-446655440000"></script>',
    }),
    PrivacySettingsResponse: success({
      respectDoNotTrack: true,
      anonymizeIp: true,
      euMode: false,
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    }),
    SharingSettingsResponse: success({
      publicEnabled: true,
      publicSlug: "example-blog",
    }),
    AnalyticsSchemaResponse: success({
      metrics: [
        {
          id: "views",
          key: "views",
          label: "Views",
          type: "integer",
          description: "Total page views.",
          unit: "count",
          aggregation: "sum",
          filterable: false,
          sortable: true,
        },
        {
          id: "bounceRate",
          key: "bounceRate",
          label: "Bounce rate",
          type: "rate",
          description: "Single-page session rate as a 0-1 ratio.",
          unit: "ratio",
          aggregation: "ratio",
          filterable: false,
          sortable: true,
        },
      ],
      dimensions: [
        {
          id: "page.path",
          key: "page.path",
          label: "Page path",
          description: "Normalized page path from the tracked URL.",
          type: "string",
          filterable: true,
          groupable: true,
          sortable: true,
        },
        {
          id: "geo.country",
          key: "geo.country",
          label: "Country",
          description: "Visitor country inferred from request metadata.",
          type: "string",
          filterable: true,
          groupable: true,
          sortable: true,
        },
      ],
      filters: ["page.path", "geo.country"],
      operators: ["eq", "in", "startsWith"],
      filterProtocol: {
        version: 1,
        urlGrammar:
          "filter[field]=operator:value; use filter[event.payload][/json-pointer]=operator:json:value for event payloads and [or.N]/[or.N.not] path segments for boolean groups.",
        fields: [
          {
            id: "page.path",
            valueKind: "string",
            operators: ["eq", "in", "startsWith"],
          },
          {
            id: "event.payload",
            valueKind: "json-scalar",
            operators: ["eq", "gte", "exists"],
          },
        ],
      },
      intervals: ["hour", "day", "week"],
      presets: ["last_7_days", "last_30_days"],
      timeRange: {
        earliestAvailableAt: "2026-01-01T00:00:00Z",
        latestAvailableAt: sampleGeneratedAt,
      },
      links: {
        overview: `/api/v1/sites/${sampleSiteId}/analytics/overview`,
        timeseries: `/api/v1/sites/${sampleSiteId}/analytics/timeseries`,
      },
    }),
    AnalyticsOverviewResponse: success(overviewMetricsExample, {
      timeRange: sampleTimeRange,
    }),
    AnalyticsTimeseriesResponse: list(
      [
        {
          start: "2026-06-26T00:00:00Z",
          end: "2026-06-27T00:00:00Z",
          views: 420,
          sessions: 260,
          visitors: 210,
          events: 38,
        },
      ],
      { timeRange: sampleTimeRange, interval: "day" },
    ),
    AnalyticsBreakdownResponse: list(
      [
        { key: "__direct__", label: "Direct", views: 5200, sessions: 3200 },
        { key: "__unknown__", label: "Unknown", views: 120, sessions: 88 },
      ],
      { timeRange: sampleTimeRange },
    ),
    AnalyticsCrossBreakdownResponse: {
      data: [
        {
          primaryKey: "US",
          primaryLabel: "United States",
          values: [
            { secondaryKey: "Chrome", secondaryLabel: "Chrome", value: 4200 },
          ],
        },
      ],
      meta: meta({
        timeRange: sampleTimeRange,
        primary: "geo.country",
        secondary: "client.browser",
        metric: "views",
      }),
    },
    AnalyticsCompareResponse: success({
      current: overviewMetricsExample,
      previous: { ...overviewMetricsExample, views: 11000, sessions: 7600 },
      change: { views: 0.136, sessions: 0.092 },
    }),
    AnalyticsExploreResponse: success(
      {
        rows: [{ "page.path": "/pricing", "geo.country": "US", views: 850 }],
        metrics: ["views"],
        dimensions: ["page.path", "geo.country"],
        filters: {
          version: 1,
          root: {
            kind: "condition",
            target: { kind: "field", field: "page.path" },
            operator: "startsWith",
            value: "/pricing",
          },
        },
      },
      { timeRange: sampleTimeRange },
    ),
    RetentionCohortsResponse: success({
      interval: "day",
      cohorts: [
        {
          start: "2026-06-01T00:00:00Z",
          size: 1000,
          periods: [
            { index: 0, visitors: 1000, rate: 1 },
            { index: 1, visitors: 340, rate: 0.34 },
          ],
        },
      ],
    }),
    EventsSummaryResponse: success({
      events: 450,
      eventTypes: 8,
      sessions: 210,
      visitors: 190,
      avgEventsPerSession: 2.14,
    }),
    EventListResponse: paginated([eventExample]),
    EventResponse: success(eventExample),
    VisitorListResponse: paginated([visitorExample]),
    VisitorResponse: success(visitorExample),
    SessionListResponse: paginated([sessionExample]),
    SessionResponse: success(sessionExample),
    FunnelListResponse: list([funnelExample]),
    FunnelResponse: success(funnelExample),
    FunnelAnalysisResponse: success(funnelAnalysisExample, {
      timeRange: sampleTimeRange,
    }),
    SavedFunnelAnalysisResponse: success(
      { funnel: funnelExample, analysis: funnelAnalysisExample },
      { timeRange: sampleTimeRange },
    ),
    PerformanceSummaryResponse: success({
      ttfb: 120,
      fcp: 820,
      lcp: 1800,
      cls: 0.04,
      inp: 140,
    }),
    PerformanceTimeseriesResponse: list(
      [
        {
          start: "2026-06-26T00:00:00Z",
          end: "2026-06-27T00:00:00Z",
          ttfb: 120,
          fcp: 820,
          lcp: 1800,
          cls: 0.04,
          inp: 140,
        },
      ],
      { timeRange: sampleTimeRange, interval: "day" },
    ),
    PerformanceBreakdownResponse: list([
      { key: "/pricing", label: "/pricing", lcp: 1800, cls: 0.04 },
    ]),
    ActiveVisitorsResponse: success({ activeVisitors: 12 }),
    RealtimeEventListResponse: list([eventExample]),
    RealtimeSessionListResponse: list([sessionExample]),
    RealtimeSnapshotResponse: success({
      activeVisitors: 12,
      events: [eventExample],
      sessions: [sessionExample],
    }),
    BatchResponse: success({
      responses: [
        { id: "overview", status: 200, body: success(overviewMetricsExample) },
        { id: "countries", status: 200, body: list([]) },
      ],
    }),
  };

  return {
    summary: operationId,
    value:
      operationExamples[operationId] ||
      (schemaName && examples[schemaName]) ||
      success({ message: "Successful response" }),
  };
}

function requestExamplesFor(schemaName: string | null) {
  const examples: Record<string, Record<string, unknown>> = {
    TokenCheckRequest: {
      default: {
        summary: "Check analytics permission",
        value: {
          checks: [{ scope: "analytics:read", siteId: sampleSiteId }],
        },
      },
    },
    SiteCreateInput: {
      default: {
        summary: "Create a site",
        value: {
          name: "Example Blog",
          domain: "example.com",
          publicEnabled: true,
          publicSlug: "example-blog",
        },
      },
    },
    SiteUpdateInput: {
      default: {
        summary: "Update a site",
        value: {
          name: "Example Blog",
          publicEnabled: false,
        },
      },
    },
    TrackingSettings: {
      default: {
        summary: "Update tracking settings",
        value: {
          trackQuery: false,
          trackHash: true,
          trackWebVitals: true,
          trackingStrength: "smart",
          allowedDomains: ["example.com"],
          excludedPaths: ["/admin"],
        },
      },
    },
    UpdatePrivacySettingsRequest: {
      default: {
        summary: "Update privacy settings",
        value: { respectDoNotTrack: true, euMode: false },
      },
    },
    SharingSettings: {
      default: {
        summary: "Update sharing settings",
        value: { publicEnabled: true, publicSlug: "example-blog" },
      },
    },
    AnalyticsExploreRequest: {
      default: {
        summary: "Explore pages by country",
        value: {
          timeRange: sampleTimeRange,
          metrics: ["views"],
          dimensions: ["page.path", "geo.country"],
          filters: {
            version: 1,
            root: {
              kind: "and",
              children: [
                {
                  kind: "condition",
                  target: { kind: "field", field: "page.path" },
                  operator: "startsWith",
                  value: "/pricing",
                },
                {
                  kind: "condition",
                  target: { kind: "field", field: "geo.country" },
                  operator: "in",
                  value: ["US", "CA"],
                },
              ],
            },
          },
          limit: 100,
        },
      },
    },
    EventSearchRequest: {
      default: {
        summary: "Search signup events",
        value: {
          timeRange: sampleTimeRange,
          filters: {
            version: 1,
            root: {
              kind: "and",
              children: [
                {
                  kind: "condition",
                  target: { kind: "field", field: "event.name" },
                  operator: "eq",
                  value: "signup",
                },
                {
                  kind: "condition",
                  target: { kind: "event-payload", path: "/plan" },
                  operator: "eq",
                  value: "pro",
                },
              ],
            },
          },
          limit: 100,
        },
      },
    },
    FunnelCreateInput: {
      default: {
        summary: "Create signup funnel",
        value: {
          name: "Signup funnel",
          steps: funnelExample.steps,
        },
      },
    },
    FunnelUpdateInput: {
      default: {
        summary: "Update signup funnel",
        value: {
          name: "Updated signup funnel",
          steps: funnelExample.steps,
        },
      },
    },
    FunnelAnalysisRequest: {
      default: {
        summary: "Analyze an ad-hoc funnel",
        value: {
          steps: funnelExample.steps,
        },
      },
    },
    BatchRequest: {
      default: {
        summary: "Batch overview and country breakdown",
        value: {
          requests: [
            {
              id: "overview",
              method: "GET",
              path: `/api/v1/sites/${sampleSiteId}/analytics/overview`,
              query: { preset: "last_30_days" },
            },
            {
              id: "countries",
              method: "GET",
              path: `/api/v1/sites/${sampleSiteId}/analytics/breakdowns/geo.country`,
              query: { preset: "last_30_days", metrics: "views,sessions" },
            },
          ],
        },
      },
    },
  };
  return schemaName ? examples[schemaName] : undefined;
}

function enrichSpecWithExamples(spec: OpenAPISpec) {
  for (const pathItem of Object.values(spec.paths)) {
    for (const method of ["get", "post", "patch", "delete"] as const) {
      const operation = pathItem[method];
      if (!operation) continue;
      const bodyContent = jsonContent(operation.requestBody);
      if (bodyContent?.schema && !bodyContent.examples) {
        const examples = requestExamplesFor(schemaRefName(bodyContent.schema));
        if (examples) bodyContent.examples = examples;
      }
      for (const [status, responseObject] of Object.entries(
        operation.responses,
      )) {
        const content = jsonContent(responseObject);
        if (!content?.schema || content.examples || content.example) continue;
        if (!["200", "201"].includes(status)) continue;
        const schemaName = schemaRefName(content.schema);
        content.examples = {
          default: responseExampleFor(schemaName, operation.operationId),
        };
      }
    }
  }
}

function buildSpec(): OpenAPISpec {
  const errorContent = {
    content: {
      [json]: {
        schema: ref("ErrorResponse"),
      },
    },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "InsightFlare API",
      description:
        "Privacy-focused web analytics API. API v1 endpoints use a team API key passed as a Bearer token in the Authorization header. The same key can connect MCP clients to the `/mcp` endpoint, where it needs `analytics:read` and can only read; editing through MCP requires OAuth. OAuth tokens are not accepted by API v1. All timestamps in typed API v1 query bodies and response objects are ISO 8601 date-time strings unless the field name explicitly ends with `Ms`. Fields ending with `Ms` represent millisecond values, such as durations or Unix timestamps depending on context. Analytics ranges use [from, to) semantics.",
      version: getAppVersion(),
      contact: {
        name: "InsightFlare",
        url: "https://github.com/ravelloh/InsightFlare",
      },
      license: {
        name: "MIT",
        url: "https://github.com/ravelloh/InsightFlare/blob/main/LICENSE",
      },
    },
    externalDocs: {
      description: "InsightFlare API documentation",
      url: "https://insight.ravelloh.com/docs",
    },
    servers: [
      { url: "https://insight.ravelloh.com", description: "Production" },
    ],
    security: [{ BearerAuth: [] }],
    tags: [
      ...apiV1TagDocs.map((tag) => ({ ...tag })),
      { name: "Dashboard", description: "Dashboard session endpoints" },
      { name: "Sharing", description: "Public shared-dashboard queries" },
      { name: "Management", description: "Dashboard management endpoints" },
      { name: "Internal", description: "Deployment or test-only endpoints" },
    ],
    paths: buildPaths(),
    components: {
      schemas: buildSchemas(),
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Team API key passed as a Bearer token in the Authorization header. Create one under API Keys in team management.",
        },
      },
      parameters: {
        SiteIdPathParam: {
          name: "siteId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
          description: "Site UUID.",
        },
        DimensionPathParam: {
          name: "dimension",
          in: "path",
          required: true,
          schema: { type: "string", maxLength: 120 },
          description: "Stable analytics dimension key.",
        },
        EventNamePathParam: {
          name: "eventName",
          in: "path",
          required: true,
          schema: { type: "string", maxLength: 120 },
          description: "Event name.",
        },
        EventIdPathParam: {
          name: "eventId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
          description: "Event UUID.",
        },
        VisitorIdPathParam: {
          name: "visitorId",
          in: "path",
          required: true,
          schema: { type: "string", maxLength: 160 },
          description: "Opaque visitor identifier.",
        },
        SessionIdPathParam: {
          name: "sessionId",
          in: "path",
          required: true,
          schema: { type: "string", maxLength: 160 },
          description: "Opaque session identifier.",
        },
        FunnelIdPathParam: {
          name: "funnelId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
          description: "Funnel UUID.",
        },
        FromQueryParam: {
          name: "from",
          in: "query",
          schema: { type: "string", format: "date-time" },
          description:
            "Inclusive ISO 8601 start time. If from, to, and preset are omitted, analytics endpoints default to the last 7 days ending at request time.",
        },
        ToQueryParam: {
          name: "to",
          in: "query",
          schema: { type: "string", format: "date-time" },
          description:
            "Exclusive ISO 8601 end time. If from, to, and preset are omitted, analytics endpoints default to the last 7 days ending at request time.",
        },
        PresetQueryParam: {
          name: "preset",
          in: "query",
          schema: ref("Preset"),
          description:
            "Named time range preset. Mutually exclusive with from and to. If from, to, and preset are omitted, analytics endpoints default to the last 7 days ending at request time.",
        },
        TimeZoneQueryParam: {
          name: "timeZone",
          in: "query",
          schema: { type: "string", maxLength: 80, default: "UTC" },
          description:
            "IANA time zone used to resolve presets. Defaults to UTC.",
        },
        IntervalQueryParam: {
          name: "interval",
          in: "query",
          schema: {
            type: "string",
            enum: ["minute", "hour", "day", "week", "month"],
            default: "day",
          },
          description: "Time bucket granularity.",
        },
        MetricsQueryParam: {
          name: "metrics",
          in: "query",
          style: "form",
          explode: false,
          schema: {
            type: "array",
            items: {
              type: "string",
              enum: [
                "views",
                "sessions",
                "visitors",
                "bounces",
                "bounceRate",
                "avgDurationMs",
                "viewsPerSession",
                "events",
              ],
            },
          },
          description: "Comma-separated metrics to include.",
        },
        FilterQueryParam: {
          name: "filter",
          in: "query",
          style: "deepObject",
          explode: true,
          schema: { type: "object", additionalProperties: { type: "string" } },
          description:
            "Canonical URL filter DSL. Use filter[field]=operator:value, for example filter[geo.country]=in:US,JP. Event payload targets use filter[event.payload][/score]=gte:json:7. Boolean groups use [or.N] and negation uses .not, for example filter[page.path][or.0]=/docs and filter[page.path][or.1.not]=/pricing. Typed values use json:<JSON>.",
        },
        LimitQueryParam: {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
          description: "Maximum number of results.",
        },
        CursorQueryParam: {
          name: "cursor",
          in: "query",
          schema: { type: "string", maxLength: MAX_CURSOR_LENGTH },
          description: "Opaque pagination cursor from the previous response.",
        },
      },
      responses: {
        BadRequest: { description: "Bad request", ...errorContent },
        Unauthorized: { description: "Authentication failed", ...errorContent },
        Forbidden: { description: "Insufficient permissions", ...errorContent },
        NotFound: { description: "Resource not found", ...errorContent },
        Conflict: { description: "Conflict", ...errorContent },
        PayloadTooLarge: { description: "Payload too large", ...errorContent },
        MethodNotAllowed: {
          description: "Method not allowed",
          ...errorContent,
        },
        InternalError: { description: "Internal error", ...errorContent },
      },
    },
  };
}

/** The typed registry is the sole source of API v1 operations. */
function pointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * Zod emits local $defs beside an inline schema, while its references are
 * rooted at #/$defs. Once that schema is embedded in an OpenAPI operation,
 * make the pointers absolute to the embedded $defs location.
 */
function rewriteEmbeddedSchemaRefs(
  value: unknown,
  pointer: string,
  inheritedDefsPointer?: string,
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      rewriteEmbeddedSchemaRefs(
        item,
        `${pointer}/${index}`,
        inheritedDefsPointer,
      ),
    );
    return;
  }
  if (!value || typeof value !== "object") return;

  const node = value as Record<string, unknown>;
  const defsPointer =
    node.$defs && typeof node.$defs === "object" && !Array.isArray(node.$defs)
      ? `${pointer}/$defs`
      : inheritedDefsPointer;
  if (
    defsPointer &&
    typeof node.$ref === "string" &&
    node.$ref.startsWith("#/$defs/")
  ) {
    const definitionPath = node.$ref
      .slice("#/$defs/".length)
      .split("/")
      .map(pointerSegment)
      .join("/");
    node.$ref = `${defsPointer}/${definitionPath}`;
  }
  for (const [key, child] of Object.entries(node)) {
    if (key !== "$ref") {
      rewriteEmbeddedSchemaRefs(
        child,
        `${pointer}/${pointerSegment(key)}`,
        defsPointer,
      );
    }
  }
}

function normalizeApiV1Security(operation: Record<string, unknown>): void {
  if (!Array.isArray(operation.security)) return;
  operation.security = operation.security.map((requirement) => {
    if (!requirement || typeof requirement !== "object") return requirement;
    const normalized = { ...(requirement as Record<string, unknown>) };
    if ("bearerAuth" in normalized) {
      normalized.BearerAuth = normalized.bearerAuth;
      delete normalized.bearerAuth;
    }
    return normalized;
  });
}

function resolveSpecPointer(spec: OpenAPISpec, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  let current: unknown = spec;
  for (const rawSegment of pointer.slice(2).split("/")) {
    if (!current || typeof current !== "object") return undefined;
    const segment = rawSegment.replaceAll("~1", "/").replaceAll("~0", "~");
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function exampleForSchema(
  spec: OpenAPISpec,
  schema: unknown,
  seen = new Set<string>(),
  name = "",
  ctx: ExampleContext = rootExampleContext(),
): unknown {
  if (!schema || typeof schema !== "object") return undefined;
  const source = schema as Record<string, unknown>;
  if (typeof source.$ref === "string") {
    if (seen.has(source.$ref)) return undefined;
    const resolved = resolveSpecPointer(spec, source.$ref);
    return resolved
      ? exampleForSchema(
          spec,
          resolved,
          new Set([...seen, source.$ref]),
          name,
          ctx,
        )
      : undefined;
  }
  if ("const" in source) return source.const;
  const type = Array.isArray(source.type)
    ? source.type.find((candidate) => candidate !== "null")
    : source.type;
  const leafKind =
    type === "string" ||
    type === "number" ||
    type === "integer" ||
    type === "boolean"
      ? type
      : undefined;
  const ruled =
    leafKind && name
      ? ruleExample(name, ctx, leafKind, source.format as string | undefined)
      : undefined;
  if (Array.isArray(source.enum) && source.enum.length > 0) {
    if (ruled === undefined && ctx.lists[ctx.lists.length - 1] === name) {
      return source.enum[ctx.index % source.enum.length];
    }
    return ruled !== undefined && source.enum.includes(ruled)
      ? ruled
      : source.enum[0];
  }
  if (ruled !== undefined && fitsSchema(ruled, source)) return ruled;
  if (source.default !== undefined) return source.default;
  if (Array.isArray(source.oneOf) || Array.isArray(source.anyOf)) {
    const variants = (source.oneOf ?? source.anyOf) as unknown[];
    const nonNull = variants.find(
      (candidate) =>
        candidate &&
        typeof candidate === "object" &&
        (candidate as Record<string, unknown>).type !== "null",
    );
    return exampleForSchema(spec, nonNull ?? variants[0], seen, name, ctx);
  }
  if (Array.isArray(source.allOf)) {
    const values = source.allOf
      .map((part) => exampleForSchema(spec, part, seen, name, ctx))
      .filter((value) => value !== undefined);
    if (values.every((value) => value && typeof value === "object")) {
      return Object.assign({}, ...values);
    }
    return values[0];
  }

  const openObject = (type === "object" || !type) && !source.properties;
  const ruledObject =
    (openObject || name === "filter") && name
      ? objectRuleExample(name, ctx)
      : undefined;
  if (ruledObject) return ruledObject;
  if (type === "object" || source.properties) {
    const properties = (source.properties ?? {}) as Record<string, unknown>;
    // Include optional fields so a later allOf branch can refine a broadly
    // typed envelope field such as data.
    const fields = Object.keys(properties);
    const result = Object.fromEntries(
      fields.map((field) => [
        field,
        exampleForSchema(
          spec,
          properties[field],
          seen,
          field,
          childExampleContext(ctx, field),
        ),
      ]),
    );
    refineObject(result, ctx);
    return result;
  }
  if (type === "array") {
    const minItems = Number(source.minItems) || 0;
    const maxItems =
      typeof source.maxItems === "number" ? source.maxItems : Infinity;
    const length = Math.min(
      maxItems,
      Math.max(minItems, ctx.lists.length === 0 ? 3 : 2),
    );
    return Array.from({ length }, (_, index) =>
      exampleForSchema(
        spec,
        source.items,
        seen,
        name,
        childExampleContext(ctx, name, { index }),
      ),
    );
  }
  if (type === "boolean") return false;
  if (type === "integer" || type === "number") return fallbackNumber(source);
  if (type === "null") return null;
  if (type === "string" || !type)
    return fallbackString(name || "value", source);
  return undefined;
}

function populateTypedApiV1Examples(spec: OpenAPISpec): void {
  const legacyOperationsWithInvalidExamples = new Set([
    "getAnalyticsFilterValues",
    "getEventFields",
  ]);
  for (const pathItem of Object.values(spec.paths)) {
    for (const operation of Object.values(pathItem)) {
      if (
        !operation ||
        Array.isArray(operation) ||
        typeof operation !== "object" ||
        ((operation as unknown as Record<string, unknown>)[
          "x-api-v1-lifecycle"
        ] !== "exposed" &&
          !legacyOperationsWithInvalidExamples.has(
            String(
              (operation as unknown as Record<string, unknown>).operationId,
            ),
          ))
      ) {
        continue;
      }
      const typedOperation = operation as unknown as Record<string, unknown>;
      const requestContent = jsonContent(typedOperation.requestBody);
      const hasDocumentedRequestExample = requestContent?.example !== undefined;
      const bodies = [
        ...(hasDocumentedRequestExample ? [] : [typedOperation.requestBody]),
        ...Object.entries(
          (typedOperation.responses ?? {}) as Record<string, unknown>,
        )
          .filter(([status]) => ["200", "201", "202"].includes(status))
          .map(([, response]) => response),
      ];
      for (const body of bodies) {
        if (!body || typeof body !== "object") continue;
        const content = (body as Record<string, unknown>).content as
          Record<string, unknown> | undefined;
        const jsonContent = content?.[json] as
          Record<string, unknown> | undefined;
        if (!jsonContent?.schema) continue;
        const example =
          body === typedOperation.requestBody
            ? exampleForSchema(spec, jsonContent.schema)
            : (apiV1OperationDocs[String(typedOperation.operationId)]
                ?.responseExample ??
              exampleForSchema(
                spec,
                jsonContent.schema,
                new Set<string>(),
                "",
                rootExampleContext(String(typedOperation.operationId)),
              ));
        if (example === undefined) continue;
        jsonContent.example = example;
        delete jsonContent.examples;
      }
    }
  }
}

function pathParameterFor(name: string): unknown {
  const reusableParameters: Record<string, string> = {
    siteId: "SiteIdPathParam",
    dimension: "DimensionPathParam",
    eventName: "EventNamePathParam",
    eventId: "EventIdPathParam",
    visitorId: "VisitorIdPathParam",
    sessionId: "SessionIdPathParam",
    funnelId: "FunnelIdPathParam",
  };
  const reusable = reusableParameters[name];
  if (reusable) return parameterRef(reusable);
  return {
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
    description: `${name} path parameter.`,
  };
}

function parameterName(parameter: unknown): string | undefined {
  if (!parameter || typeof parameter !== "object") return undefined;
  const entry = parameter as Record<string, unknown>;
  if (typeof entry.name === "string") return entry.name;
  if (typeof entry.$ref === "string") {
    const componentName = entry.$ref
      .split("/")
      .at(-1)
      ?.replace(/PathParam$/, "");
    return componentName
      ? componentName.charAt(0).toLowerCase() + componentName.slice(1)
      : undefined;
  }
  return undefined;
}

function ensureTypedPathParameters(
  path: string,
  operation: Record<string, unknown>,
): void {
  const requiredNames = [...path.matchAll(/\{([^}]+)\}/g)].map(
    (match) => match[1],
  );
  if (requiredNames.length === 0) return;
  const parameters = Array.isArray(operation.parameters)
    ? [...operation.parameters]
    : [];
  const declared = new Set(parameters.map(parameterName).filter(Boolean));
  for (const name of requiredNames) {
    if (!declared.has(name)) parameters.push(pathParameterFor(name));
  }
  operation.parameters = parameters;
}

function referencedComponentNames(value: unknown): Set<string> {
  const names = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;
    const entry = node as Record<string, unknown>;
    if (typeof entry.$ref === "string") {
      const match = entry.$ref.match(/^#\/components\/([^/]+)\/([^/]+)$/);
      if (match) names.add(`${match[1]}/${match[2]}`);
    }
    Object.values(entry).forEach(visit);
  };
  visit(value);
  return names;
}

/** Remove legacy component definitions no longer reachable from the active API. */
function pruneUnusedComponents(spec: OpenAPISpec): void {
  const reachable = referencedComponentNames(spec.paths);
  const componentGroups = ["schemas", "parameters", "responses"] as const;
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of componentGroups) {
      for (const [name, component] of Object.entries(spec.components[group])) {
        const key = `${group}/${name}`;
        if (!reachable.has(key)) continue;
        for (const dependency of referencedComponentNames(component)) {
          if (!reachable.has(dependency)) {
            reachable.add(dependency);
            changed = true;
          }
        }
      }
    }
  }
  for (const group of componentGroups) {
    spec.components[group] = Object.fromEntries(
      Object.entries(spec.components[group]).filter(([name]) =>
        reachable.has(`${group}/${name}`),
      ),
    );
  }
}

function mergeApiV1TargetOperations(spec: OpenAPISpec): void {
  const targetPaths = buildApiV1OpenApiPaths();
  const methods = new Set<HttpMethod>(["get", "post", "patch", "delete"]);
  // API v1 is registry-owned. The legacy generator is only retained as a
  // source for shared components while its stale v1 operations are removed.
  spec.paths = Object.fromEntries(
    Object.entries(spec.paths).filter(([path]) => !path.startsWith("/api/v1")),
  );
  for (const [path, targetPathItem] of Object.entries(targetPaths)) {
    const pathItem = spec.paths[path] ?? {};
    for (const [method, targetOperation] of Object.entries(targetPathItem)) {
      if (!methods.has(method as HttpMethod)) {
        continue;
      }
      const operation = JSON.parse(JSON.stringify(targetOperation)) as Record<
        string,
        unknown
      >;
      rewriteEmbeddedSchemaRefs(
        operation,
        `#/paths/${pointerSegment(path)}/${method}`,
      );
      normalizeApiV1Security(operation);
      ensureTypedPathParameters(path, operation);
      operation["x-required-scopes"] = operation["x-api-v1-scopes"] ?? [];
      pathItem[method as HttpMethod] = operation as unknown as Operation;
    }
    spec.paths[path] = pathItem;
  }
}

/**
 * The registry owns API v1, while these routes are implemented by the rest of
 * the Hono application. Keep their public HTTP shapes in the same generated
 * document so the main OpenAPI contract describes the whole origin API.
 */
function mergeProjectOperations(spec: OpenAPISpec): void {
  const genericResponse = {
    description:
      "JSON response. The response shape is owned by the dashboard protocol and is not part of the public API v1 contract.",
    content: {
      [json]: {
        schema: { type: "object", additionalProperties: true },
      },
    },
  };
  const genericError = {
    description: "Error response.",
    content: {
      [json]: {
        schema: ref("ErrorResponse"),
      },
    },
  };
  const publicRouteSecurity: Array<Record<string, unknown>> = [];
  const dashboardSession = [{ DashboardSession: [] }];
  const e2eControlToken = [{ E2EControlToken: [] }];
  const sharedQueryPaths = [
    "overview",
    "trend",
    "pages",
    "pages-dashboard",
    "referrers",
    "retention",
    "performance",
    "countries",
    "filter-values",
    "event-types",
    "overview-page-path",
    "overview-page-title",
    "overview-page-hostname",
    "overview-page-entry",
    "overview-page-exit",
    "overview-source-domain",
    "overview-source-channel",
    "overview-client-browser",
    "overview-client-os-version",
    "overview-client-device-type",
    "overview-client-language",
    "overview-client-screen-size",
    "overview-geo-country",
    "overview-geo-region",
    "overview-geo-city",
    "overview-geo-continent",
    "overview-geo-timezone",
    "overview-geo-organization",
    "overview-geo-points",
    "browser-trend",
    "browser-engine-trend",
    "browser-version-breakdown",
    "browser-cross-breakdown",
    "client-cross-breakdown",
    "browser-radar",
    "referrer-radar",
    "referrer-dimension-trend",
    "client-dimension-trend",
    "utm-dimension-trend",
    "utm-source",
    "utm-medium",
    "utm-campaign",
    "utm-term",
    "utm-content",
  ];
  const dashboardQueryPaths = [
    ...sharedQueryPaths,
    "events-summary",
    "events-trend",
    "events-records",
    "event-type-fields",
    "event-type-field-values",
    "event-type-context",
    "event-type-detail",
    "event-record-detail",
    "sessions",
    "session-detail",
    "visitor-detail",
    "visitors",
  ];
  const jsonObjectBody = {
    required: true,
    description:
      "Dashboard protocol payload. This internal request shape is not part of the public API v1 contract.",
    content: {
      [json]: {
        schema: { type: "object", additionalProperties: true },
        example: {},
      },
    },
  };
  const routes: Array<{
    path: string;
    methods: readonly HttpMethod[];
    operationId: string;
    summary: string;
    tag: string;
    security?: Array<Record<string, unknown>>;
    internal?: boolean;
    parameters?: unknown[];
    requestBody?: unknown;
    responses?: Record<string, unknown>;
  }> = [
    {
      path: "/collect",
      methods: ["post"],
      operationId: "collect.ingest",
      summary: "Ingest a tracking event",
      tag: "Ingestion",
      security: publicRouteSecurity,
      requestBody: {
        description:
          "Tracker event payload. The tracker SDK is the authoritative producer for this ingestion protocol.",
        content: {
          [json]: {
            schema: { type: "object", additionalProperties: true },
            example: {},
          },
        },
      },
    },
    {
      path: "/script.js",
      methods: ["get"],
      operationId: "tracker.script",
      summary: "Get the tracking script",
      tag: "Ingestion",
      security: publicRouteSecurity,
      parameters: [
        {
          name: "siteId",
          in: "query",
          required: true,
          schema: { type: "string", minLength: 1 },
          description: "Site identifier embedded in the tracker snippet.",
        },
      ],
      responses: {
        "200": {
          description: "JavaScript tracker source.",
          content: {
            "application/javascript": { schema: { type: "string" } },
          },
        },
        "400": {
          description: "The siteId query parameter is missing or invalid.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        "404": {
          description: "The site does not have a tracking configuration.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        "405": {
          description: "Only GET is supported.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        "500": {
          description: "Tracker configuration or assembly failed.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
      },
    },
    {
      path: "/.well-known/openapi.json",
      methods: ["get"],
      operationId: "wellKnown.openapi",
      summary: "Get the OpenAPI document",
      tag: "Discovery",
      security: publicRouteSecurity,
    },
    {
      path: "/.well-known/skills.json",
      methods: ["get"],
      operationId: "wellKnown.skills",
      summary: "Get the API skills manifest",
      tag: "Discovery",
      security: publicRouteSecurity,
    },
    {
      path: "/.well-known/security.txt",
      methods: ["get"],
      operationId: "wellKnown.security",
      summary: "Get security contact information",
      tag: "Discovery",
      security: publicRouteSecurity,
    },
    {
      path: "/.well-known/health",
      methods: ["get"],
      operationId: "wellKnown.health",
      summary: "Get service health",
      tag: "Health",
      security: publicRouteSecurity,
      responses: {
        "302": {
          description: "Redirects to `/healthz` for the live readiness check.",
          headers: {
            Location: {
              description: "Target health endpoint path (`/healthz`).",
              schema: { type: "string", enum: ["/healthz"] },
            },
          },
        },
        "200": response(
          "Service is ready (after following redirect)",
          "HealthResponse",
          healthReadyExample,
        ),
        "503": response(
          "Service is not ready (after following redirect)",
          "HealthUnavailableResponse",
          healthUnavailableExample,
        ),
      },
    },
    {
      path: "/.well-known/change-password",
      methods: ["get"],
      operationId: "wellKnown.changePassword",
      summary: "Get the password change entry point",
      tag: "Discovery",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/session",
      methods: ["post"],
      operationId: "public.session.login",
      summary: "Create a dashboard session",
      tag: "Dashboard",
      security: publicRouteSecurity,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/public/session",
      methods: ["delete"],
      operationId: "public.session.logout",
      summary: "End a dashboard session",
      tag: "Dashboard",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/login-security",
      methods: ["get"],
      operationId: "public.loginSecurity.get",
      summary: "Get login security settings",
      tag: "Dashboard",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/account-links/inspect",
      methods: ["post"],
      operationId: "public.accountLinks.inspect",
      summary: "Inspect an account link",
      tag: "Dashboard",
      security: publicRouteSecurity,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/public/account-links/complete",
      methods: ["post"],
      operationId: "public.accountLinks.complete",
      summary: "Complete an account link",
      tag: "Dashboard",
      security: publicRouteSecurity,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/public/resources/world-countries",
      methods: ["get"],
      operationId: "public.resources.worldCountries",
      summary: "List world countries",
      tag: "Dashboard",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/resources/wiki-summary",
      methods: ["get"],
      operationId: "public.resources.wikiSummary",
      summary: "Get a wiki summary",
      tag: "Dashboard",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/share/{slug}/site",
      methods: ["get"],
      operationId: "public.share.site",
      summary: "Get public shared-site metadata",
      tag: "Sharing",
      security: publicRouteSecurity,
    },
    {
      path: "/api/public/share/{slug}/{queryPath}",
      methods: ["get"],
      operationId: "public.share.query",
      summary: "Run a public shared-dashboard query",
      tag: "Sharing",
      security: publicRouteSecurity,
      parameters: [
        {
          name: "queryPath",
          in: "path",
          required: true,
          schema: { type: "string", enum: sharedQueryPaths },
          description: "Shared dashboard query name.",
        },
      ],
    },
    {
      path: "/api",
      methods: ["get"],
      operationId: "api.redirectToV1",
      summary: "Redirect to the API v1 entry point",
      tag: "Discovery",
      security: publicRouteSecurity,
      responses: { "307": { description: "Temporary redirect to /api/v1." } },
    },
    {
      path: "/api/private/session",
      methods: ["get"],
      operationId: "private.session.get",
      summary: "Get the current dashboard session",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/notifications",
      methods: ["get"],
      operationId: "private.notifications.list",
      summary: "List dashboard notifications",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/notifications/preferences",
      methods: ["get"],
      operationId: "private.notifications.preferences.get",
      summary: "Get notification preferences",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/notifications/preferences",
      methods: ["patch"],
      operationId: "private.notifications.preferences.update",
      summary: "Update notification preferences",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/private/notifications/{messageId}",
      methods: ["patch"],
      operationId: "private.notifications.update",
      summary: "Update a notification",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/private/notifications",
      methods: ["patch"],
      operationId: "private.notifications.markAllRead",
      summary: "Mark all dashboard notifications as read",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/private/releases/compare",
      methods: ["get"],
      operationId: "private.releases.compare",
      summary: "Compare releases",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/archive/manifest",
      methods: ["get"],
      operationId: "private.archive.manifest",
      summary: "Get an archive manifest",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/archive/file",
      methods: ["get", "head"],
      operationId: "private.archive.file",
      summary: "Download an archive file",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/saved-filters",
      methods: ["get"],
      operationId: "private.savedFilters.list",
      summary: "List saved filters",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/saved-filters",
      methods: ["post"],
      operationId: "private.savedFilters.create",
      summary: "Create a saved filter",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/private/saved-filters/{filterId}",
      methods: ["get", "put", "delete"],
      operationId: "private.savedFilters.update",
      summary: "Get, update, or delete a saved filter",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
  ];

  routes.push(
    {
      path: "/api/private/team-dashboard",
      methods: ["get"],
      operationId: "private.teamDashboard",
      summary: "Get dashboard-wide team analytics",
      tag: "Dashboard",
      security: dashboardSession,
    },
    {
      path: "/api/private/{queryPath}",
      methods: ["get"],
      operationId: "private.dashboardQuery",
      summary: "Run a dashboard analytics query",
      tag: "Dashboard",
      security: dashboardSession,
      parameters: [
        {
          name: "queryPath",
          in: "path",
          required: true,
          schema: { type: "string", enum: dashboardQueryPaths },
          description: "Dashboard analytics query name.",
        },
      ],
    },
    {
      path: "/api/private/funnels",
      methods: ["get", "post", "delete"],
      operationId: "private.funnels",
      summary: "Manage dashboard funnels",
      tag: "Dashboard",
      security: dashboardSession,
      requestBody: jsonObjectBody,
    },
    {
      path: "/api/private/realtime/ws",
      methods: ["get"],
      operationId: "private.realtime.websocket",
      summary: "Open the dashboard realtime WebSocket",
      tag: "Dashboard",
      security: dashboardSession,
      responses: { "101": { description: "WebSocket protocol switch." } },
    },
  );

  const adminMethods: Record<string, readonly HttpMethod[]> = {
    "account-links": ["post"],
    users: ["get", "post", "patch"],
    profile: ["get", "post", "patch"],
    teams: ["get", "post", "patch"],
    "team-invites": ["get", "post", "patch"],
    sites: ["get", "post", "patch"],
    members: ["get", "post", "patch"],
    "site-config": ["get", "post", "patch"],
    "script-snippet": ["get"],
    "api-keys": ["get", "post", "patch"],
    "notification-email": ["get", "post", "patch", "delete"],
    "notification-email/test": ["post"],
    "login-turnstile": ["get", "post", "patch", "delete"],
    "login-turnstile/test": ["post"],
    "analytics-engine-config": ["get", "post", "patch", "delete"],
    "performance-reporting-config": ["get", "patch"],
    "request-observation": ["get"],
    "notification-email-preview": ["post"],
    "notification-rules": ["get", "post", "patch", "delete"],
    "notification-rules/preview": ["post"],
    "notification-rules/run": ["post"],
    "notification-test": ["post"],
    "system-performance": ["get"],
    "scheduled-tasks": ["get", "patch"],
    "do-diagnostic": ["get"],
    "e2e/flush": ["post"],
  };
  for (const [adminPath, methods] of Object.entries(adminMethods)) {
    routes.push({
      path: `/api/private/admin/${adminPath}`,
      methods,
      operationId: `private.admin.${adminPath.replaceAll("/", ".")}`,
      summary: `Manage ${adminPath.replaceAll("-", " ")}`,
      tag: "Management",
      security: dashboardSession,
      internal: true,
      requestBody: jsonObjectBody,
    });
  }

  const e2eRoutes: Array<[string, readonly HttpMethod[], string]> = [
    ["/clock", ["get"], "Read the E2E clock"],
    ["/clock/set", ["post"], "Set the E2E clock"],
    ["/clock/advance", ["post"], "Advance the E2E clock"],
    ["/scheduled/run", ["post"], "Run an E2E scheduled task"],
    ["/ingest/flush", ["post"], "Flush E2E ingestion"],
    ["/ingest/status", ["get"], "Get E2E ingestion status"],
  ];
  for (const [path, methods, summary] of e2eRoutes) {
    routes.push({
      path: `/__e2e__${path}`,
      methods,
      operationId: `internal.e2e${path.replaceAll("/", ".")}`,
      summary,
      tag: "Internal",
      security: e2eControlToken,
      internal: true,
      requestBody: jsonObjectBody,
    });
  }

  for (const route of routes) {
    const pathItem = spec.paths[route.path] ?? {};
    const definedParameters = new Set(
      (route.parameters ?? [])
        .map((parameter) =>
          parameter && typeof parameter === "object" && "name" in parameter
            ? String(parameter.name)
            : "",
        )
        .filter(Boolean),
    );
    const pathParameters = [...route.path.matchAll(/\{([^}]+)\}/g)]
      .map((match) => match[1])
      .filter((name) => !definedParameters.has(name))
      .map((name) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string" },
        description: `${name} path parameter.`,
      }));
    for (const method of route.methods) {
      const requiresBody = ["post", "put", "patch"].includes(method);
      const responseSet = route.responses ?? {
        "200": genericResponse,
        "400": genericError,
        ...(route.security && route.security.length > 0
          ? { "401": genericError, "403": genericError }
          : {}),
      };
      pathItem[method] = {
        operationId:
          route.methods.length === 1
            ? route.operationId
            : `${route.operationId}.${method}`,
        summary: route.summary,
        description: route.internal
          ? `${route.summary}. This endpoint is internal to the InsightFlare dashboard and is not a public API v1 compatibility contract.`
          : `${route.summary}.`,
        tags: [route.tag],
        "x-required-scopes": [],
        ...(route.internal ? { "x-internal": true } : {}),
        ...(route.security ? { security: route.security } : {}),
        ...(route.parameters || pathParameters.length > 0
          ? { parameters: [...pathParameters, ...(route.parameters ?? [])] }
          : {}),
        ...(requiresBody && route.requestBody
          ? { requestBody: route.requestBody }
          : {}),
        responses: responseSet,
      } as Operation;
    }
    spec.paths[route.path] = pathItem;
  }
}

/**
 * The published document is an external integration contract, not a catalog
 * of dashboard browser protocols, administrative actions, or test controls.
 */
function retainPublishedOperations(spec: OpenAPISpec): void {
  const publishedPaths = new Set([
    "/healthz",
    "/collect",
    "/script.js",
    "/.well-known/openapi.json",
    "/.well-known/skills.json",
    "/.well-known/health",
  ]);
  spec.paths = Object.fromEntries(
    Object.entries(spec.paths).filter(
      ([path]) => path.startsWith("/api/v1") || publishedPaths.has(path),
    ),
  );
}

function pruneUnusedTags(spec: OpenAPISpec): void {
  const usedTags = new Set<string>();
  for (const pathItem of Object.values(spec.paths)) {
    for (const operation of Object.values(pathItem)) {
      if (
        !operation ||
        typeof operation !== "object" ||
        Array.isArray(operation)
      ) {
        continue;
      }
      const tags = (operation as unknown as { tags?: unknown }).tags;
      if (!Array.isArray(tags)) continue;
      for (const tag of tags) {
        if (typeof tag === "string") usedTags.add(tag);
      }
    }
  }
  spec.tags = spec.tags.filter((tag) => usedTags.has(tag.name));
}

async function main() {
  const spec = buildSpec();
  enrichSpecWithExamples(spec);
  const root = resolve(import.meta.dirname, "..");
  mergeApiV1TargetOperations(spec);
  mergeProjectOperations(spec);
  retainPublishedOperations(spec);
  deduplicateOperationSchemas(spec);
  populateTypedApiV1Examples(spec);
  pruneUnusedComponents(spec);
  pruneUnusedTags(spec);
  const yamlPath = resolve(root, "docs", "openapi.yaml");
  const jsonPath = resolve(root, "docs", "openapi.json");

  writeAtomically(yamlPath, YAML.stringify(spec, { indent: 2 }));
  writeAtomically(jsonPath, `${JSON.stringify(spec, null, 2)}\n`);

  rlog.success(`Generated ${yamlPath}`);
  rlog.success(`Generated ${jsonPath}`);
}

await main();

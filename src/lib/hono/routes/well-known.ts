import { Hono } from "hono";

import { readAgentSkill, skillDirectory } from "@/lib/agent/skills/registry";
import type { AppEnv } from "@/lib/hono/types";

import openapiSpec from "../../../../docs/openapi.json";
import skillsSpec from "../../../../docs/skills.json";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "public, max-age=3600, s-maxage=3600",
  "access-control-allow-origin": "*",
};

const TEXT_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "public, max-age=3600, s-maxage=3600",
  "access-control-allow-origin": "*",
};

const SECURITY_TXT = `Contact: mailto:contact@insightflare.net
Expires: 2027-06-25T00:00:00.000Z
Preferred-Languages: en, zh, ja
Acknowledgments: https://github.com/RavelloH/InsightFlare
Policy: https://github.com/RavelloH/InsightFlare/blob/main/SECURITY.md
`;

function getBaseUrl(request: Request): string {
  const host =
    request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") ?? "https";
  if (!host) return new URL(request.url).origin;
  return `${proto}://${host}`;
}

export const wellKnownRoutes = new Hono<AppEnv>();

wellKnownRoutes.on(
  "HEAD",
  "/.well-known/openapi.json",
  () => new Response(null, { status: 200, headers: JSON_HEADERS }),
);

wellKnownRoutes.get("/.well-known/openapi.json", (c) => {
  const baseUrl = getBaseUrl(c.req.raw);
  const dynamicSpec = {
    ...openapiSpec,
    servers: openapiSpec.servers.map(
      (server: { url: string; description: string }) => ({
        ...server,
        url: baseUrl,
      }),
    ),
  };
  return new Response(JSON.stringify(dynamicSpec), {
    status: 200,
    headers: JSON_HEADERS,
  });
});

// Discover static API contracts without downloading the full OpenAPI document.
type OpenApiOperation = {
  operationId: string;
  summary?: string;
  tags?: string[];
  "x-api-v1-scopes"?: string[];
  "x-api-v1-batch-eligible"?: boolean;
  "x-api-v1-conditional-scopes"?: unknown[];
};
const documentedOperations = Object.entries(openapiSpec.paths).flatMap(
  ([path, entry]) =>
    Object.entries(entry).flatMap(([method, value]) => {
      if (
        !["get", "post", "put", "patch", "delete", "head"].includes(method) ||
        !value ||
        typeof value !== "object" ||
        !("operationId" in value)
      )
        return [];
      return [{ path, method, operation: value as OpenApiOperation }];
    }),
);
const operationsPath = "/.well-known/api-operations.json";

wellKnownRoutes.get(
  operationsPath,
  () =>
    new Response(
      JSON.stringify({
        version: openapiSpec.info.version,
        openapi: "/.well-known/openapi.json",
        operations: documentedOperations.map(({ path, method, operation }) => ({
          id: operation.operationId,
          method: method.toUpperCase(),
          path,
          summary: operation.summary,
          tags: operation.tags,
          scopes: operation["x-api-v1-scopes"],
          conditionalScopes: operation["x-api-v1-conditional-scopes"],
          batchEligible: operation["x-api-v1-batch-eligible"],
          schema:
            "/.well-known/api-operations/" +
            encodeURIComponent(operation.operationId) +
            ".json",
        })),
      }),
      { status: 200, headers: JSON_HEADERS },
    ),
);

// Preserve all local JSON pointers, including recursive schema definitions.
// Copy only referenced nodes instead of expanding recursive schemas.
function operationDocument(
  entry: (typeof documentedOperations)[number],
  baseUrl: string,
) {
  const source = openapiSpec as unknown as Record<string, unknown>;
  const document: Record<string, unknown> = {
    openapi: openapiSpec.openapi,
    info: openapiSpec.info,
    servers: [{ url: baseUrl }],
    security: openapiSpec.security,
    paths: {
      [entry.path]: { [entry.method]: structuredClone(entry.operation) },
    },
    components: {
      securitySchemes: structuredClone(openapiSpec.components.securitySchemes),
    },
  };
  const visited = new Set<string>();
  const read = (parts: string[]) =>
    parts.reduce<unknown>(
      (node, key) =>
        node && typeof node === "object"
          ? (node as Record<string, unknown>)[key]
          : undefined,
      source,
    );
  const copy = (parts: string[], value: unknown) => {
    let target = document;
    for (const key of parts.slice(0, -1)) {
      const existing = target[key];
      if (!existing || typeof existing !== "object") target[key] = {};
      target = target[key] as Record<string, unknown>;
    }
    const key = parts.at(-1)!;
    if (!(key in target)) target[key] = structuredClone(value);
  };
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (
      "$ref" in node &&
      typeof node.$ref === "string" &&
      node.$ref.startsWith("#/") &&
      !visited.has(node.$ref)
    ) {
      visited.add(node.$ref);
      const parts = node.$ref
        .slice(2)
        .split("/")
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
      const value = read(parts);
      if (value !== undefined) {
        copy(parts, value);
        visit(value);
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(document);
  return document;
}
wellKnownRoutes.get("/.well-known/api-operations/:filename", (c) => {
  const filename = c.req.param("filename");
  const entry =
    filename.endsWith(".json") &&
    documentedOperations.find(
      ({ operation }) => operation.operationId === filename.slice(0, -5),
    );
  if (!entry) return new Response(null, { status: 404 });
  return new Response(
    JSON.stringify(operationDocument(entry, getBaseUrl(c.req.raw))),
    {
      status: 200,
      headers: JSON_HEADERS,
    },
  );
});

wellKnownRoutes.on(
  "HEAD",
  "/.well-known/skills.json",
  () => new Response(null, { status: 200, headers: JSON_HEADERS }),
);

wellKnownRoutes.get("/.well-known/skills.json", (c) => {
  const body = JSON.stringify(skillsSpec).replaceAll(
    "${baseUrl}",
    getBaseUrl(c.req.raw),
  );
  return new Response(body, { status: 200, headers: JSON_HEADERS });
});

// Static task recipes, served individually without the full legacy manifest.
wellKnownRoutes.get(
  "/.well-known/skills/index.json",
  () =>
    new Response(
      JSON.stringify({
        version: skillsSpec.version,
        legacy: "/.well-known/skills.json",
        skills: skillDirectory()
          .filter((skill) => skill.interfaces.api)
          .map((skill) => ({
            id: skill.id,
            intent: skill.intent,
            scope: skill.scope,
            href:
              "/.well-known/skills/" + encodeURIComponent(skill.id) + ".json",
          })),
      }),
      { status: 200, headers: JSON_HEADERS },
    ),
);
wellKnownRoutes.get("/.well-known/skills/:filename", (c) => {
  const filename = c.req.param("filename");
  const skill =
    filename.endsWith(".json") && readAgentSkill(filename.slice(0, -5), "api");
  if (!skill) return new Response(null, { status: 404 });
  return new Response(JSON.stringify(skill), {
    status: 200,
    headers: JSON_HEADERS,
  });
});

wellKnownRoutes.on(
  "HEAD",
  "/.well-known/security.txt",
  () => new Response(null, { status: 200, headers: TEXT_HEADERS }),
);

wellKnownRoutes.get(
  "/.well-known/security.txt",
  () => new Response(SECURITY_TXT, { status: 200, headers: TEXT_HEADERS }),
);

wellKnownRoutes.on(
  "HEAD",
  "/.well-known/change-password",
  () => new Response(null, { status: 200 }),
);

wellKnownRoutes.get("/.well-known/change-password", (c) => {
  if (c.req.raw.method === "HEAD") return new Response(null, { status: 200 });
  return Response.redirect(`${getBaseUrl(c.req.raw)}/app`, 302);
});

wellKnownRoutes.on(
  "HEAD",
  "/.well-known/health",
  () => new Response(null, { status: 200 }),
);

wellKnownRoutes.get("/.well-known/health", (c) => {
  if (c.req.raw.method === "HEAD") return new Response(null, { status: 200 });
  return Response.redirect(`${getBaseUrl(c.req.raw)}/healthz`, 302);
});

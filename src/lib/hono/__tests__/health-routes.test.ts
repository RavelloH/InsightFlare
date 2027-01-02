// @vitest-environment node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { healthRoutes } from "@/lib/hono/routes/health";

type OpenApiSchema = {
  $ref?: string;
  type?: string;
  format?: string;
  enum?: unknown[];
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, OpenApiSchema>;
};

type OpenApiResponse = {
  description?: string;
  content?: {
    "application/json"?: {
      schema?: OpenApiSchema;
      example?: unknown;
    };
  };
};

type OpenApiSpec = {
  paths: Record<
    string,
    Record<
      string,
      {
        operationId?: string;
        security?: unknown[];
        responses?: Record<string, OpenApiResponse>;
      }
    >
  >;
  components: {
    schemas: Record<string, OpenApiSchema>;
  };
};

function resolveOpenApiSchema(
  spec: OpenApiSpec,
  schema: OpenApiSchema | undefined,
): OpenApiSchema {
  expect(schema).toBeDefined();
  if (!schema) throw new Error("Missing OpenAPI schema");
  if (!schema.$ref) return schema;
  const prefix = "#/components/schemas/";
  expect(schema.$ref.startsWith(prefix)).toBe(true);
  const name = schema.$ref.slice(prefix.length);
  const resolved = spec.components.schemas[name];
  expect(resolved, `Missing schema ${name}`).toBeDefined();
  return resolved;
}

function assertMatchesOpenApiSchema(
  spec: OpenApiSpec,
  value: unknown,
  rawSchema: OpenApiSchema | undefined,
  path = "$",
): void {
  const schema = resolveOpenApiSchema(spec, rawSchema);

  if (schema.enum) {
    expect(schema.enum, `${path} enum`).toContain(value);
  }

  if (schema.type === "boolean") {
    expect(typeof value, `${path} type`).toBe("boolean");
    return;
  }

  if (schema.type === "string") {
    expect(typeof value, `${path} type`).toBe("string");
    if (schema.format === "date-time") {
      expect(
        Number.isNaN(Date.parse(value as string)),
        `${path} ISO date-time`,
      ).toBe(false);
    }
    return;
  }

  if (schema.type === "object") {
    expect(value, `${path} object`).toBeTypeOf("object");
    expect(value, `${path} non-null`).not.toBeNull();
    expect(Array.isArray(value), `${path} non-array`).toBe(false);
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};

    for (const requiredKey of schema.required ?? []) {
      expect(
        Object.prototype.hasOwnProperty.call(record, requiredKey),
        `${path}.${requiredKey} required`,
      ).toBe(true);
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        expect(
          Object.prototype.hasOwnProperty.call(properties, key),
          `${path}.${key} unexpected additional property`,
        ).toBe(true);
      }
    }

    for (const [key, propSchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        assertMatchesOpenApiSchema(
          spec,
          record[key],
          propSchema,
          `${path}.${key}`,
        );
      }
    }
  }
}

const fullEnv = {
  DB: {},
  INGEST_DO: {},
  SITE_SETTINGS_KV: {},
  MAIN_SECRET: "a-very-strong-main-secret-value-for-health-tests",
  ARCHIVE_BUCKET: {},
  TASK_RUNNER_DO: {},
};

async function fetchHealth(env: Record<string, unknown>) {
  const response = await healthRoutes.fetch(
    new Request("https://app.test/healthz"),
    env as never,
  );
  const text = await response.text();
  const body = JSON.parse(text) as {
    ok: boolean;
    service: string;
    now: string;
    bindings: {
      d1: boolean;
      durableObject: boolean;
      kv: boolean;
      secret: boolean;
      taskRunner: boolean;
      r2Archive: boolean;
    };
  };
  return { response, body, text };
}

describe("GET /healthz", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 200 and ok: true when all required bindings and optional ARCHIVE_BUCKET are present", async () => {
    const { response, body, text } = await fetchHealth(fullEnv);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "insightflare",
      bindings: {
        d1: true,
        durableObject: true,
        kv: true,
        secret: true,
        taskRunner: true,
        r2Archive: true,
      },
    });
    expect(Number.isNaN(Date.parse(body.now))).toBe(false);
    expect(text).not.toContain(fullEnv.MAIN_SECRET);
  });

  it("returns 200 and ok: true when optional ARCHIVE_BUCKET and TASK_RUNNER_DO are absent", async () => {
    const {
      ARCHIVE_BUCKET: _archive,
      TASK_RUNNER_DO: _taskRunner,
      ...requiredOnlyEnv
    } = fullEnv;
    const { response, body } = await fetchHealth(requiredOnlyEnv);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "insightflare",
      bindings: {
        d1: true,
        durableObject: true,
        kv: true,
        secret: true,
        taskRunner: false,
        r2Archive: false,
      },
    });
  });

  it("returns 200 and ok: true when legacy DAILY_SALT_SECRET is configured instead of MAIN_SECRET", async () => {
    const { MAIN_SECRET: _mainSecret, ...withoutMainSecret } = fullEnv;
    const legacySecret = "legacy-daily-salt-secret-value";
    const { response, body, text } = await fetchHealth({
      ...withoutMainSecret,
      DAILY_SALT_SECRET: legacySecret,
    });

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      bindings: {
        d1: true,
        durableObject: true,
        kv: true,
        secret: true,
      },
    });
    expect(text).not.toContain(legacySecret);
  });

  it("returns 200 and ok: true when MAIN_SECRET is whitespace-only but DAILY_SALT_SECRET is valid", async () => {
    const { response, body } = await fetchHealth({
      ...fullEnv,
      MAIN_SECRET: "   \t\n ",
      DAILY_SALT_SECRET: "legacy-daily-salt-secret-value",
    });

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.bindings.secret).toBe(true);
  });

  it("returns 200 and ok: true in runtime DEMO_MODE without bindings or secrets", async () => {
    const { response, body } = await fetchHealth({ DEMO_MODE: "1" });

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "insightflare",
      bindings: {
        d1: false,
        durableObject: false,
        kv: false,
        secret: false,
        taskRunner: false,
        r2Archive: false,
      },
    });
  });

  it("returns 200 and ok: true in build-time VITE_DEMO_MODE without bindings or secrets", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    const { response, body } = await fetchHealth({});

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "insightflare",
      bindings: {
        d1: false,
        durableObject: false,
        kv: false,
        secret: false,
        taskRunner: false,
        r2Archive: false,
      },
    });
  });

  it("returns 503 and ok: false for an empty Worker environment", async () => {
    const { response, body } = await fetchHealth({});

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      service: "insightflare",
      bindings: {
        d1: false,
        durableObject: false,
        kv: false,
        secret: false,
        taskRunner: false,
        r2Archive: false,
      },
    });
  });

  it("returns 503 and ok: false when DB is missing", async () => {
    const { DB: _db, ...envWithoutDb } = fullEnv;
    const { response, body } = await fetchHealth(envWithoutDb);

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      bindings: {
        d1: false,
        durableObject: true,
        kv: true,
        secret: true,
      },
    });
  });

  it("returns 503 and ok: false when INGEST_DO is missing", async () => {
    const { INGEST_DO: _ingestDo, ...envWithoutDo } = fullEnv;
    const { response, body } = await fetchHealth(envWithoutDo);

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      bindings: {
        d1: true,
        durableObject: false,
        kv: true,
        secret: true,
      },
    });
  });

  it("returns 503 and ok: false when SITE_SETTINGS_KV is missing", async () => {
    const { SITE_SETTINGS_KV: _kv, ...envWithoutKv } = fullEnv;
    const { response, body } = await fetchHealth(envWithoutKv);

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      bindings: {
        d1: true,
        durableObject: true,
        kv: false,
        secret: true,
      },
    });
  });

  it("returns 503 and ok: false when root secret is missing", async () => {
    const { MAIN_SECRET: _mainSecret, ...envWithoutSecret } = fullEnv;
    const { response, body } = await fetchHealth(envWithoutSecret);

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      bindings: {
        d1: true,
        durableObject: true,
        kv: true,
        secret: false,
      },
    });
  });

  it("returns 503 and ok: false when root secrets are empty or whitespace-only", async () => {
    const emptyResult = await fetchHealth({
      ...fullEnv,
      MAIN_SECRET: "",
      DAILY_SALT_SECRET: "",
    });
    expect(emptyResult.response.status).toBe(503);
    expect(emptyResult.body.ok).toBe(false);
    expect(emptyResult.body.bindings.secret).toBe(false);

    const whitespaceResult = await fetchHealth({
      ...fullEnv,
      MAIN_SECRET: "   \t\n  ",
      DAILY_SALT_SECRET: "  ",
    });
    expect(whitespaceResult.response.status).toBe(503);
    expect(whitespaceResult.body.ok).toBe(false);
    expect(whitespaceResult.body.bindings.secret).toBe(false);
  });
});

describe("GET /healthz OpenAPI contract parity", () => {
  const openapi = JSON.parse(
    readFileSync(resolve(process.cwd(), "docs/openapi.json"), "utf8"),
  ) as OpenApiSpec;
  const healthOp = openapi.paths["/healthz"]?.get;

  it("publishes honest 200 and 503 schemas and examples without stale status/timestamp fields", () => {
    expect(healthOp?.operationId).toBe("getHealth");
    expect(healthOp?.security).toEqual([]);
    expect(healthOp?.responses?.["400"]).toBeUndefined();

    const readyJson =
      healthOp?.responses?.["200"]?.content?.["application/json"];
    const unavailableJson =
      healthOp?.responses?.["503"]?.content?.["application/json"];

    expect(readyJson?.schema?.$ref).toBe("#/components/schemas/HealthResponse");
    expect(unavailableJson?.schema?.$ref).toBe(
      "#/components/schemas/HealthUnavailableResponse",
    );
    expect(readyJson?.example).toBeDefined();
    expect(unavailableJson?.example).toBeDefined();

    assertMatchesOpenApiSchema(openapi, readyJson?.example, readyJson?.schema);
    assertMatchesOpenApiSchema(
      openapi,
      unavailableJson?.example,
      unavailableJson?.schema,
    );

    const serializedExamples = JSON.stringify([
      readyJson?.example,
      unavailableJson?.example,
    ]);
    expect(serializedExamples).not.toContain('"status"');
    expect(serializedExamples).not.toContain('"timestamp"');
  });

  it("matches live handler 200 and 503 payloads against the published OpenAPI schemas", async () => {
    const cases: Array<{
      name: string;
      env: Record<string, unknown>;
      expectedStatus: 200 | 503;
    }> = [
      { name: "full bindings + secret", env: fullEnv, expectedStatus: 200 },
      {
        name: "required bindings only",
        env: {
          DB: {},
          INGEST_DO: {},
          SITE_SETTINGS_KV: {},
          MAIN_SECRET: fullEnv.MAIN_SECRET,
        },
        expectedStatus: 200,
      },
      { name: "demo mode", env: { DEMO_MODE: "1" }, expectedStatus: 200 },
      { name: "empty env", env: {}, expectedStatus: 503 },
      {
        name: "missing DB",
        env: {
          INGEST_DO: {},
          SITE_SETTINGS_KV: {},
          MAIN_SECRET: fullEnv.MAIN_SECRET,
        },
        expectedStatus: 503,
      },
      {
        name: "missing root secret",
        env: {
          DB: {},
          INGEST_DO: {},
          SITE_SETTINGS_KV: {},
        },
        expectedStatus: 503,
      },
    ];

    for (const testCase of cases) {
      const { response, body, text } = await fetchHealth(testCase.env);
      expect(response.status, testCase.name).toBe(testCase.expectedStatus);
      const declared =
        healthOp?.responses?.[String(response.status)]?.content?.[
          "application/json"
        ];
      expect(
        declared?.schema,
        `${testCase.name} declared schema`,
      ).toBeDefined();
      assertMatchesOpenApiSchema(openapi, body, declared?.schema);
      expect(text).not.toContain(fullEnv.MAIN_SECRET);
    }
  });
});

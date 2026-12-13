import { describe, expect, it } from "vitest";

import {
  applyAnalyticsEngineDisabledFallback,
  applyWranglerEnvOverrides,
  deploymentOrigin,
  isAnalyticsEngineNotEnabledError,
} from "./wrangler-env-overrides";

it("seeds only an unambiguous custom domain in the selected Worker environment", () => {
  const route = { custom_domain: true, pattern: "stats.example.org" };
  expect(deploymentOrigin({ routes: [route] })).toBe(
    "https://stats.example.org",
  );
  expect(deploymentOrigin({ env: { prod: { route } } }, "prod")).toBe(
    "https://stats.example.org",
  );
  expect(deploymentOrigin({ route }, "prod")).toBeUndefined();
  for (const config of [
    { workers_dev: true },
    { routes: [route, route] },
    { route, routes: [route] },
    { route: "stats.example.org/*" },
    { route: { ...route, custom_domain: false } },
    ...[
      "*.example.org",
      "x.example.org/path",
      "x.example.org?x",
      "x.example.org@other.net",
    ].map((pattern) => ({ route: { ...route, pattern } })),
  ])
    expect(deploymentOrigin(config)).toBeUndefined();
});
const BASE_CONFIG = `name = "insightflare"

[vars]
SESSION_WINDOW_MINUTES = "30" # keep comment

[[d1_databases]]
binding = "DB"
database_name = "insightflare"
database_id = "YOUR_D1_ID"
migrations_dir = "./migrations"

[[kv_namespaces]]
binding = "SITE_SETTINGS_KV"
id = "YOUR_KV_ID"

[[analytics_engine_datasets]]
binding = "REQUEST_ANALYTICS"
dataset = "insightflare_request_events"

[[analytics_engine_datasets]]
binding = "TRAFFIC_ANALYTICS"
dataset = "insightflare_traffic_events"

[[analytics_engine_datasets]]
binding = "EVENT_ANALYTICS"
dataset = "insightflare_event_facts"

[env.production]
name = "insightflare-production"

[env.production.vars]
SESSION_WINDOW_MINUTES = "30"

[[env.production.d1_databases]]
binding = "DB"
database_name = "insightflare"
database_id = "PROD_D1_ID"
migrations_dir = "./migrations"

[[env.production.analytics_engine_datasets]]
binding = "REQUEST_ANALYTICS"
dataset = "insightflare_request_events"

[[env.production.analytics_engine_datasets]]
binding = "TRAFFIC_ANALYTICS"
dataset = "insightflare_traffic_events"

[[env.production.analytics_engine_datasets]]
binding = "EVENT_ANALYTICS"
dataset = "insightflare_event_facts"
`;

describe("applyWranglerEnvOverrides", () => {
  it("overrides root vars and resource bindings from environment values", () => {
    const result = applyWranglerEnvOverrides(BASE_CONFIG, {
      SESSION_WINDOW_MINUTES: "45",
      INSIGHTFLARE_D1_DATABASE_ID: "d1-id",
      INSIGHTFLARE_SITE_SETTINGS_KV_ID: "kv-id",
      INSIGHTFLARE_VAR_CUSTOM_FLAG: "enabled",
    });

    expect(result.applied).toEqual([
      "[vars].SESSION_WINDOW_MINUTES",
      "[vars].CUSTOM_FLAG",
      "[[d1_databases]].database_id",
      "[[kv_namespaces]].id",
    ]);
    expect(result.content).toContain(
      'SESSION_WINDOW_MINUTES = "45" # keep comment',
    );
    expect(result.content).toContain('CUSTOM_FLAG = "enabled"');
    expect(result.content).toContain('database_id = "d1-id"');
    expect(result.content).toContain('id = "kv-id"');
  });

  it("passes through explicit engine rollback and empty site allowlists", () => {
    const root = applyWranglerEnvOverrides(BASE_CONFIG, {
      INGEST_ENGINE: "v1",
      INGEST_ENGINE_V2_SITES: "",
    });
    expect(root.content).toContain('INGEST_ENGINE = "v1"');
    expect(root.content).toContain('INGEST_ENGINE_V2_SITES = ""');

    const scoped = applyWranglerEnvOverrides(
      BASE_CONFIG,
      {
        INGEST_ENGINE_V2_SITES: "*",
        INSIGHTFLARE_PRODUCTION_INGEST_ENGINE_V2_SITES: "",
      },
      "production",
    );
    expect(scoped.content).toContain('INGEST_ENGINE_V2_SITES = ""');
    expect(scoped.content).not.toContain('INGEST_ENGINE_V2_SITES = "*"');

    const prefixed = applyWranglerEnvOverrides(BASE_CONFIG, {
      INSIGHTFLARE_VAR_INGEST_ENGINE_V2_SITES: "",
    });
    expect(prefixed.content).toContain('INGEST_ENGINE_V2_SITES = ""');
  });

  it("replaces an existing CRLF variable without duplicating it", () => {
    const config = `[vars]\r\nDEMO_MODE = "1"\r\n[[migrations]]\r\ntag = "v1"\r\n`;
    const result = applyWranglerEnvOverrides(config, { DEMO_MODE: "1" });

    expect(result.content.match(/^DEMO_MODE\s*=/gm)).toHaveLength(1);
    expect(result.content).toContain('DEMO_MODE = "1"\r\n');
  });

  it("overrides root and environment worker names", () => {
    const rootResult = applyWranglerEnvOverrides(BASE_CONFIG, {
      INSIGHTFLARE_WORKER_NAME: "custom-root",
    });
    const envResult = applyWranglerEnvOverrides(
      BASE_CONFIG,
      {
        INSIGHTFLARE_PRODUCTION_WORKER_NAME: "custom-production",
      },
      "production",
    );

    expect(rootResult.content).toContain('name = "custom-root"');
    expect(envResult.content).toContain(
      '[env.production]\nname = "custom-production"',
    );
    expect(envResult.content).toContain('name = "insightflare"');
  });

  it("targets the selected Wrangler environment and supports env-specific names", () => {
    const result = applyWranglerEnvOverrides(
      BASE_CONFIG,
      {
        INSIGHTFLARE_PRODUCTION_D1_DATABASE_ID: "production-d1-id",
        INSIGHTFLARE_PRODUCTION_VAR_CUSTOM_FLAG: "prod-enabled",
      },
      "production",
    );

    expect(result.applied).toEqual([
      "[env.production.vars].CUSTOM_FLAG",
      "[[env.production.d1_databases]].database_id",
    ]);
    expect(result.content).toContain('database_id = "production-d1-id"');
    expect(result.content).toContain('CUSTOM_FLAG = "prod-enabled"');
    expect(result.content).toContain('database_id = "YOUR_D1_ID"');
  });

  it("creates the optional R2 binding when a bucket name is supplied", () => {
    const result = applyWranglerEnvOverrides(BASE_CONFIG, {
      INSIGHTFLARE_ARCHIVE_BUCKET_NAME: "archive",
      INSIGHTFLARE_ARCHIVE_PREVIEW_BUCKET_NAME: "archive-preview",
    });

    expect(result.content).toContain("[[r2_buckets]]");
    expect(result.content).toContain('binding = "ARCHIVE_BUCKET"');
    expect(result.content).toContain('bucket_name = "archive"');
    expect(result.content).toContain('preview_bucket_name = "archive-preview"');
  });

  it("removes root Analytics Engine binding and writes disabled runtime var", () => {
    const result = applyAnalyticsEngineDisabledFallback(BASE_CONFIG);

    expect(result.content).not.toContain("[[analytics_engine_datasets]]");
    expect(result.content).toContain(
      "[[env.production.analytics_engine_datasets]]",
    );
    expect(result.content).toContain(
      'INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED = "1"',
    );
  });

  it("removes all root Analytics Engine datasets when disabled", () => {
    const result = applyAnalyticsEngineDisabledFallback(BASE_CONFIG);
    const rootContent = result.content.split("[env.production]")[0] ?? "";

    expect(rootContent).not.toContain('binding = "REQUEST_ANALYTICS"');
    expect(rootContent).not.toContain('binding = "TRAFFIC_ANALYTICS"');
    expect(rootContent).not.toContain('binding = "EVENT_ANALYTICS"');
    expect(rootContent).not.toContain(
      'dataset = "insightflare_request_events"',
    );
    expect(rootContent).not.toContain(
      'dataset = "insightflare_traffic_events"',
    );
    expect(rootContent).not.toContain('dataset = "insightflare_event_facts"');
  });

  it("targets environment Analytics Engine binding for env deploys", () => {
    const result = applyAnalyticsEngineDisabledFallback(
      BASE_CONFIG,
      "production",
    );

    expect(result.content).toContain("[[analytics_engine_datasets]]");
    expect(result.content).not.toContain(
      "[[env.production.analytics_engine_datasets]]",
    );
    const envContent = result.content.split("[env.production]")[1] ?? "";
    expect(envContent).not.toContain('binding = "REQUEST_ANALYTICS"');
    expect(envContent).not.toContain('binding = "TRAFFIC_ANALYTICS"');
    expect(envContent).not.toContain('binding = "EVENT_ANALYTICS"');
    expect(result.content).toContain("[env.production.vars]");
    expect(result.content).toContain(
      'INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED = "1"',
    );
  });

  it("recognizes Cloudflare Analytics Engine disabled deploy errors", () => {
    expect(
      isAnalyticsEngineNotEnabledError(
        "You need to enable Analytics Engine. [code: 10089]",
      ),
    ).toBe(true);
    expect(isAnalyticsEngineNotEnabledError("different deploy error")).toBe(
      false,
    );
  });
});

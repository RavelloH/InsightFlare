import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { experimental_readRawConfig } from "wrangler";

import { deployWorker } from "./deploy";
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

  it("switches Workers Logs without touching the other log settings", () => {
    const config = `${BASE_CONFIG}
[observability]
[observability.logs]
enabled = false
invocation_logs = true
`;
    const on = applyWranglerEnvOverrides(config, {
      INSIGHTFLARE_WORKERS_LOGS: "1",
    });
    expect(on.applied).toEqual(["[observability.logs].enabled"]);
    expect(on.content).toBe(
      config.replace("enabled = false", "enabled = true"),
    );
    expect(
      applyWranglerEnvOverrides(on.content, {
        INSIGHTFLARE_WORKERS_LOGS: "off",
      }).content,
    ).toBe(config);

    const scoped = applyWranglerEnvOverrides(
      config,
      {
        INSIGHTFLARE_WORKERS_LOGS: "0",
        INSIGHTFLARE_PRODUCTION_WORKERS_LOGS: "true",
      },
      "production",
    );
    expect(scoped.content).toBe(
      `${config}\n[env.production.observability.logs]\nenabled = true\n`,
    );

    expect(applyWranglerEnvOverrides(config, {}).content).toBe(config);
    expect(() =>
      applyWranglerEnvOverrides(config, { INSIGHTFLARE_WORKERS_LOGS: "yes!" }),
    ).toThrow("INSIGHTFLARE_WORKERS_LOGS must be 1 or 0");
  });

  it("ships with Workers Logs off and keeps them in the maintainer environment", () => {
    const { rawConfig } = experimental_readRawConfig({
      config: path.resolve(import.meta.dirname, "../wrangler.toml"),
    });
    expect(rawConfig.observability?.logs?.enabled).toBe(false);
    expect(rawConfig.env?.ravelloh?.observability?.logs?.enabled).toBe(true);
  });

  it("passes through explicit engine rollback and empty site allowlists", () => {
    const root = applyWranglerEnvOverrides(BASE_CONFIG, {
      INGEST_ENGINE: "v1",
      INGEST_ENGINE_V2_SITES: "",
    });
    expect(root.content).not.toContain('INGEST_ENGINE = "v1"');
    expect(root.content).not.toContain('INGEST_ENGINE_V2_SITES = ""');

    const scoped = applyWranglerEnvOverrides(
      BASE_CONFIG,
      {
        INGEST_ENGINE_V2_SITES: "*",
        INSIGHTFLARE_PRODUCTION_INGEST_ENGINE_V2_SITES: "",
      },
      "production",
    );
    expect(scoped.content).not.toContain('INGEST_ENGINE_V2_SITES = ""');
    expect(scoped.content).not.toContain('INGEST_ENGINE_V2_SITES = "*"');

    const prefixed = applyWranglerEnvOverrides(BASE_CONFIG, {
      INSIGHTFLARE_VAR_INGEST_ENGINE_V2_SITES: "",
    });
    expect(prefixed.content).not.toContain('INGEST_ENGINE_V2_SITES = ""');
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
describe("Worker deployment and instance initialization", () => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const db = { binding: "DB", database_name: "custom", database_id: id };
  const route = { custom_domain: true, pattern: "stats.example.org" };
  const config = {
    route,
    d1_databases: [db],
    durable_objects: {
      bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
    },
    migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
  };
  let root: string, generated: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "insightflare-wrangler-"));
    generated = path.join(root, "dist", "server", "wrangler.json");
    fs.mkdirSync(path.dirname(generated), { recursive: true });
    fs.writeFileSync(generated, JSON.stringify(config));
    fs.writeFileSync(
      path.join(root, "wrangler.toml"),
      `${BASE_CONFIG.replace("YOUR_D1_ID", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")}
[[durable_objects.bindings]]
name = "TASK_RUNNER_DO"
class_name = "TaskRunner"

[[migrations]]
tag = "v5"
new_sqlite_classes = ["TaskRunner"]
`,
    );
    for (const key of [
      "INSIGHTFLARE_D1_DATABASE",
      "CLOUDFLARE_ENV",
      "INSIGHTFLARE_ENV",
      "INSIGHTFLARE_WRANGLER_CONFIG",
    ])
      vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function harness(onCommand?: (args: string[]) => void) {
    const calls: string[][] = [];
    return {
      calls,
      run: (argv: string[] = []) =>
        deployWorker(
          argv,
          {
            logFilePath: path.join(root, "deploy.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              calls.push(args.slice(1));
              onCommand?.(args.slice(1));
            },
          },
          root,
        ),
    };
  }
  it("uses the generated binding over divergent source defaults and never overwrites an existing instance", async () => {
    const { run, calls } = harness();
    await run();
    expect(calls[0]).toEqual(["deploy", "--config", generated]);
    expect(calls[1].slice(0, -1)).toEqual([
      "d1",
      "execute",
      "DB",
      "--config",
      generated,
      "--remote",
      "--command",
    ]);
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(
        "CREATE TABLE configs(config_key TEXT PRIMARY KEY,value_json TEXT)",
      );
      const read = () =>
        sqlite.prepare("SELECT value_json FROM configs").get()?.value_json;
      sqlite.exec(calls[1].at(-1)!);
      const first = read();
      expect(JSON.parse(String(first))).toMatchObject({
        publicOrigin: "https://stats.example.org",
      });
      await run([
        "--public-origin",
        "https://other.example.org",
        "--database",
        "custom",
      ]);
      sqlite.exec(calls[3].at(-1)!);
      expect(read()).toEqual(first);
    } finally {
      sqlite.close();
    }
  });
  it("uses the same TOML when there is no build, with administrator confirmation for unknown domains", async () => {
    fs.unlinkSync(generated);
    const { run, calls } = harness();
    await run();
    expect(calls).toHaveLength(1);
    await run(["--public-origin", "https://worker.example.org"]);
    expect(calls[1][2]).toBe(path.join(root, "wrangler.toml"));
    expect(calls[2][4]).toBe(calls[1][2]);
  });
  it("honors explicit config, named environment and the successful AE fallback", async () => {
    const custom = path.join(root, "named.json");
    fs.writeFileSync(
      custom,
      JSON.stringify({
        ...config,
        env: {
          prod: {
            ...config,
            route: { ...route, pattern: "prod.example.org" },
            d1_databases: [
              {
                ...db,
                database_name: "prod",
                database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              },
            ],
            analytics_engine_datasets: [{ binding: "AE" }],
          },
        },
      }),
    );
    let first = true;
    const { calls, run } = harness(() => {
      if (first) {
        first = false;
        throw Error("[code: 10089]");
      }
    });
    await run(["--config", custom, "--env", "prod", "--database=prod"]);
    const fallback = path.join(root, "named.ae-disabled.json");
    expect(calls[0]).toEqual(["deploy", "--config", custom, "--env", "prod"]);
    expect(calls[1]).toEqual(["deploy", "--config", fallback, "--env", "prod"]);
    expect(calls[2].slice(0, -1)).toEqual([
      "d1",
      "execute",
      "DB",
      "--config",
      fallback,
      "--env",
      "prod",
      "--remote",
      "--command",
    ]);
    expect(
      JSON.parse(fs.readFileSync(fallback, "utf8")).env.prod
        .analytics_engine_datasets,
    ).toBeUndefined();
    expect(calls[2].at(-1)).toContain(
      Buffer.from("https://prod.example.org").toString("hex"),
    );
  });
  it("rejects conflicting explicit selectors, missing environments and ambiguous bindings", async () => {
    const { calls, run } = harness();
    await expect(run(["--database", "insightflare"])).rejects.toThrow(
      /database/,
    );
    await expect(
      run(["--env", "wrong", "--public-origin", "https://other.example.org"]),
    ).rejects.toThrow(/DB/);
    for (const bindings of [
      [],
      [db, db],
      [db, { ...db, binding: "OTHER", database_name: "DB" }],
      [{ ...db, database_id: "YOUR_D1_ID" }],
    ]) {
      fs.writeFileSync(
        generated,
        JSON.stringify({ route, d1_databases: bindings }),
      );
      await expect(run()).rejects.toThrow(/DB/);
    }
    fs.writeFileSync(
      generated,
      JSON.stringify({
        route,
        d1_databases: [
          db,
          {
            binding: "custom",
            database_name: "other",
            database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          },
        ],
      }),
    );
    await expect(run(["--database", "custom"])).rejects.toThrow(/database/);
    expect(calls).toHaveLength(0);
  });
  it("uses Wrangler's selected environment and refuses conflicting or incomplete selectors", async () => {
    vi.stubEnv("CLOUDFLARE_ENV", "prod");
    fs.writeFileSync(
      generated,
      JSON.stringify({
        ...config,
        env: {
          prod: { ...config, route: { ...route, pattern: "prod.example.org" } },
        },
      }),
    );
    const { calls, run } = harness();
    await run();
    expect(calls[0].slice(-2)).toEqual(["--env", "prod"]);
    expect(calls[1].slice(5, 7)).toEqual(["--env", "prod"]);
    expect(calls[1].at(-1)).toContain(
      Buffer.from("https://prod.example.org").toString("hex"),
    );
    for (const args of [
      ["--database"],
      ["--config", "--dry-run"],
      ["--env=prod", "--env=other"],
      ["--dry-run=true"],
    ])
      await expect(run(args)).rejects.toThrow();
    vi.stubEnv("INSIGHTFLARE_D1_DATABASE", "wrong");
    await expect(run()).rejects.toThrow(/database/);
    expect(calls).toHaveLength(2);
  });
  it("never writes on dry run, failed deploy or a changed binding", async () => {
    const dry = harness();
    await dry.run(["--dry-run"]);
    expect(dry.calls).toEqual([["deploy", "--config", generated, "--dry-run"]]);
    const failed = harness(() => {
      throw Error("upload error");
    });
    await expect(failed.run()).rejects.toThrow("upload error");
    expect(failed.calls).toHaveLength(1);
    const changed = harness(() =>
      fs.writeFileSync(
        generated,
        JSON.stringify({
          route,
          d1_databases: [
            { ...db, database_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
          ],
        }),
      ),
    );
    await expect(changed.run()).rejects.toThrow(/changed/);
    expect(changed.calls).toHaveLength(1);
  });
  it("reports a failed seed without treating it as an upload failure", async () => {
    let failed = false;
    const { calls, run } = harness(([cmd]) => {
      if (cmd === "d1" && !failed) {
        failed = true;
        throw Error("D1 write failed");
      }
    });
    await expect(run()).rejects.toThrow("D1 write failed");
    await run();
    expect(calls.map(([cmd]) => cmd)).toEqual(["deploy", "d1", "deploy", "d1"]);
  });
});

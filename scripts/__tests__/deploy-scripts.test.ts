import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { cloudflare } from "@cloudflare/vite-plugin";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

import { SUPPORTED_LOCALES } from "../../src/lib/i18n/config";
import { buildWorker, prebuildArgs } from "../build";
import {
  checkEnvironmentVariables,
  hasUsableSecretSource,
  loadDevVars,
  resolveCheckEnv,
  sanitizeWranglerDiagnostic,
  validateSecret,
} from "../check-env";
import {
  assertDbEnvironment,
  parseDbOptions,
  resolveDbTarget,
  runDbAction,
  wranglerArgs as dbWranglerArgs,
} from "../db";
import { deployWorker } from "../deploy";
import {
  isInteractiveAction,
  isReadOnlyAction,
  parseOpsOptions,
  runOpsAction,
  wranglerArgs as opsWranglerArgs,
} from "../ops";
import {
  migrationArgs,
  runtimeSecretsAvailable,
  shouldPrecheck,
  withAdjacentTempPrecheckConfig,
} from "../prebuild";
import { buildArgs, deployArgs, publishWorker } from "../publish";
import {
  createRuntime,
  failedBuildMarkerPath,
  generatedArtifactProvenancePath,
  parseCommonOptions,
  writeGeneratedArtifactProvenance,
} from "../shared/deploy-runtime";
import { ROOT_DIR } from "../shared/paths";

const STRONG_SECRET = "a9F#2kL8mQ!4vX7zP1wR6nT0bY5cH3jU";
const SHORT_SECRET = "a9F#2kL8mQ!4vX7zP1wR"; // 20 chars (< 32)
const LOW_ENTROPY_SECRET = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; // 36 chars, 0 bits

afterEach(() => {
  vi.unstubAllEnvs();
});

function createIsolatedWranglerFixture(options?: {
  databaseName?: string;
  envBlock?: { databaseName: string; name: string };
}): { configPath: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insightflare-prebuild-"));
  const migrationsDir = path.join(dir, "migrations");
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.writeFileSync(
    path.join(migrationsDir, "0001_init.sql"),
    "CREATE TABLE IF NOT EXISTS _fixture_check (id INTEGER PRIMARY KEY);\n",
  );

  const lines = [
    'name = "insightflare"',
    'compatibility_date = "2026-03-01"',
    "",
    "[[durable_objects.bindings]]",
    'name = "TASK_RUNNER_DO"',
    'class_name = "TaskRunner"',
    "",
    "[[migrations]]",
    'tag = "v5"',
    'new_sqlite_classes = ["TaskRunner"]',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    `database_name = "${options?.databaseName ?? "insightflare"}"`,
    'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
    `migrations_dir = ${JSON.stringify(migrationsDir)}`,
  ];

  if (options?.envBlock) {
    lines.push(
      "",
      `[env.${options.envBlock.name}]`,
      `name = "insightflare-${options.envBlock.name}"`,
      `[[env.${options.envBlock.name}.durable_objects.bindings]]`,
      'name = "TASK_RUNNER_DO"',
      'class_name = "TaskRunner"',
      `[[env.${options.envBlock.name}.migrations]]`,
      'tag = "v5"',
      'new_sqlite_classes = ["TaskRunner"]',
      `[[env.${options.envBlock.name}.d1_databases]]`,
      'binding = "DB"',
      `database_name = "${options.envBlock.databaseName}"`,
      'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
      `migrations_dir = ${JSON.stringify(migrationsDir)}`,
    );
  }

  const configPath = path.join(dir, "wrangler.toml");
  fs.writeFileSync(configPath, `${lines.join("\n")}\n`);
  fs.symlinkSync(
    path.join(ROOT_DIR, "node_modules"),
    path.join(dir, "node_modules"),
    "dir",
  );
  return { configPath, dir };
}

describe("prebuild.ts D1 resolution and secret precheck", () => {
  it("runs precheck on both local and cf targets while allowing runtime-injected cf secrets", () => {
    expect(shouldPrecheck("local")).toBe(true);
    expect(shouldPrecheck("cf")).toBe(true);
    expect(shouldPrecheck("demo")).toBe(false);

    expect(runtimeSecretsAvailable("local")).toBe(true);
    expect(runtimeSecretsAvailable("cf")).toBe(false);
    expect(runtimeSecretsAvailable("demo")).toBe(false);
  });

  it("builds migrationArgs from the active Wrangler config DB binding and respects --database", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "custom-analytics-db",
      envBlock: { databaseName: "staging-analytics-db", name: "staging" },
    });
    try {
      const defaultArgs = migrationArgs(
        parseCommonOptions([
          "--target",
          "local",
          "--config",
          fixture.configPath,
        ]),
        fixture.configPath,
      );
      expect(defaultArgs.slice(1)).toEqual([
        "d1",
        "migrations",
        "apply",
        "custom-analytics-db",
        "--config",
        fixture.configPath,
        "--local",
      ]);

      const envArgs = migrationArgs(
        parseCommonOptions([
          "--target",
          "cf",
          "--config",
          fixture.configPath,
          "--env",
          "staging",
        ]),
        fixture.configPath,
      );
      expect(envArgs.slice(1)).toEqual([
        "d1",
        "migrations",
        "apply",
        "staging-analytics-db",
        "--config",
        fixture.configPath,
        "--remote",
        "--env",
        "staging",
      ]);

      const explicitArgs = migrationArgs(
        parseCommonOptions([
          "--target",
          "cf",
          "--config",
          fixture.configPath,
          "--database",
          "DB",
        ]),
        fixture.configPath,
      );
      expect(explicitArgs.slice(1)).toEqual([
        "d1",
        "migrations",
        "apply",
        "DB",
        "--config",
        fixture.configPath,
        "--remote",
      ]);

      expect(
        migrationArgs(
          parseCommonOptions(["--target", "demo"]),
          fixture.configPath,
        ),
      ).toEqual([]);
      expect(
        migrationArgs(
          parseCommonOptions([
            "--target",
            "cf",
            "--config",
            fixture.configPath,
            "--dry-run",
          ]),
          fixture.configPath,
        ),
      ).toEqual([]);
      expect(
        migrationArgs(
          parseCommonOptions([
            "--target",
            "local",
            "--config",
            fixture.configPath,
            "--dry-run",
          ]),
          fixture.configPath,
        ),
      ).toEqual([]);

      // Inherited CLOUDFLARE_ENV-only selects staging in prebuild before target validation
      vi.stubEnv("CLOUDFLARE_ENV", "staging");
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      const cfEnvOnlyArgs = migrationArgs(
        parseCommonOptions(["--target", "cf", "--config", fixture.configPath]),
        fixture.configPath,
      );
      expect(cfEnvOnlyArgs.slice(1)).toEqual([
        "d1",
        "migrations",
        "apply",
        "staging-analytics-db",
        "--config",
        fixture.configPath,
        "--remote",
        "--env",
        "staging",
      ]);

      // Explicit empty --env="" overrides inherited CLOUDFLARE_ENV back to top-level
      const explicitEmptyArgs = migrationArgs(
        parseCommonOptions([
          "--target",
          "cf",
          "--config",
          fixture.configPath,
          "--env=",
        ]),
        fixture.configPath,
      );
      expect(explicitEmptyArgs.slice(1)).toEqual([
        "d1",
        "migrations",
        "apply",
        "custom-analytics-db",
        "--config",
        fixture.configPath,
        "--remote",
      ]);

      // Conflicting alias inside staging is caught when CLOUDFLARE_ENV=staging even when top-level is clean
      const crossEnvConfig = path.join(fixture.dir, "cross-env.toml");
      fs.writeFileSync(
        crossEnvConfig,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "default-db"',
          "",
          "[env.staging]",
          'name = "insightflare-staging"',
          "[[env.staging.d1_databases]]",
          'binding = "staging-db"',
          'database_name = "other-db"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-db"',
        ].join("\n"),
      );
      expect(() =>
        migrationArgs(
          parseCommonOptions(["--target", "cf", "--config", crossEnvConfig]),
          crossEnvConfig,
        ),
      ).toThrow(/unique/);
      expect(
        migrationArgs(
          parseCommonOptions([
            "--target",
            "cf",
            "--config",
            crossEnvConfig,
            "--env=",
          ]),
          crossEnvConfig,
        ).slice(1),
      ).toEqual([
        "d1",
        "migrations",
        "apply",
        "default-db",
        "--config",
        crossEnvConfig,
        "--remote",
      ]);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("blocks routine local prebuild --target cf without --allow-remote and skips remote D1 writes on --dry-run", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "remote-safety-db",
    });
    try {
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );

      const refused = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(refused.status).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain("--allow-remote");

      const dryRun = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(dryRun.status, dryRun.stdout + dryRun.stderr).toBe(0);
      expect(dryRun.stdout + dryRun.stderr).toContain(
        "D1 migration skipped for dry run.",
      );
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    {
      args: [] as string[],
      databaseName: "insightflare",
      env: {} as Record<string, string>,
      label: "default wrangler.toml",
    },
    {
      args: [] as string[],
      databaseName: "insightflare",
      env: { INSIGHTFLARE_D1_DATABASE_NAME: "custom-analytics-db" },
      label: "INSIGHTFLARE_D1_DATABASE_NAME override",
    },
    {
      args: [] as string[],
      databaseName: "insightflare",
      env: { D1_DATABASE_NAME: "d1-env-analytics-db" },
      label: "D1_DATABASE_NAME override",
    },
    {
      args: [] as string[],
      databaseName: "my-custom-prod-db",
      env: {} as Record<string, string>,
      label: "custom wrangler.toml database_name",
    },
    {
      args: ["--env", "staging"],
      databaseName: "insightflare",
      env: {} as Record<string, string>,
      envBlock: { databaseName: "staging-custom-db", name: "staging" },
      label: "named --env block",
    },
    {
      args: ["--database", "DB"],
      databaseName: "explicit-override-db",
      env: {} as Record<string, string>,
      label: "explicit --database override",
    },
  ])(
    "executes local prebuild --skip-sdk cleanly for $label",
    ({ args, databaseName, env, envBlock }) => {
      const fixture = createIsolatedWranglerFixture({
        databaseName,
        envBlock,
      });
      try {
        const stripEnvKeys = new Set([
          "CF_PAGES",
          "CF_BUILD_ID",
          "CF_BUILD_TOKEN",
          "CLOUDFLARE_BUILD_ID",
          "CLOUDFLARE_BUILD_TOKEN",
          "WORKERS_CI",
          "INSIGHTFLARE_D1_DATABASE",
          "INSIGHTFLARE_D1_DATABASE_NAME",
          "D1_DATABASE_NAME",
          "INSIGHTFLARE_WRANGLER_CONFIG",
          "INSIGHTFLARE_ENV",
          "DAILY_SALT_SECRET",
          "DEMO_MODE",
        ]);
        const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
        );
        const tsxCli = path.join(
          ROOT_DIR,
          "node_modules",
          "tsx",
          "dist",
          "cli.mjs",
        );
        const result = spawnSync(
          process.execPath,
          [
            tsxCli,
            path.join(ROOT_DIR, "scripts", "prebuild.ts"),
            "--target",
            "local",
            "--skip-sdk",
            "--config",
            fixture.configPath,
            ...args,
          ],
          {
            cwd: fixture.dir,
            encoding: "utf8",
            env: {
              ...cleanEnv,
              MAIN_SECRET: STRONG_SECRET,
              ...env,
            },
          },
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
      } finally {
        fs.rmSync(fixture.dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("executes local prebuild --skip-sdk with Wrangler-compatible .dev.vars and .dev.vars.<env> exclusivity without leaking secrets", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "insightflare",
      envBlock: { databaseName: "staging-local-db", name: "staging" },
    });
    try {
      const envSpecificSecret = "k4M!9pQ2xV7zR1wN6bT0cH3jU8aF5dL=";
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        [
          "# Local development secrets",
          `MAIN_SECRET="${STRONG_SECRET}"`,
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars.staging"),
        ["# Staging lacks MAIN_SECRET", "TEST_FLAG=1", ""].join("\n"),
      );

      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "CLOUDFLARE_INCLUDE_PROCESS_ENV",
        "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV",
        "WORKERS_CI",
        "INSIGHTFLARE_D1_DATABASE",
        "INSIGHTFLARE_D1_DATABASE_NAME",
        "D1_DATABASE_NAME",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "BOOTSTRAP_ADMIN_PASSWORD",
        "DEMO_MODE",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );

      // Selected .dev.vars.staging is exclusive: even though base .dev.vars AND process.env
      // have MAIN_SECRET, real Wrangler staging bindings lack MAIN_SECRET so prebuild must fail.
      const stagingMissingSecretResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--skip-sdk",
          "--dry-run",
          "--env",
          "staging",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      const missingSecretOutput =
        stagingMissingSecretResult.stdout + stagingMissingSecretResult.stderr;
      expect(stagingMissingSecretResult.status, missingSecretOutput).toBe(1);
      expect(missingSecretOutput).not.toContain(STRONG_SECRET);

      // Providing MAIN_SECRET in .dev.vars.staging passes prebuild without MAIN_SECRET in process.env.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars.staging"),
        [
          "# Staging secrets",
          `MAIN_SECRET="${envSpecificSecret}"`,
          'BOOTSTRAP_ADMIN_PASSWORD="strong-local-admin-password"',
          "",
        ].join("\n"),
      );
      const stagingResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--skip-sdk",
          "--env",
          "staging",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      const combinedOutput = stagingResult.stdout + stagingResult.stderr;
      expect(stagingResult.status, combinedOutput).toBe(0);
      expect(combinedOutput).not.toContain(envSpecificSecret);
      expect(combinedOutput).not.toContain("strong-local-admin-password");
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("ignores .dev.vars files during cf target prebuild checks", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "insightflare",
    });
    try {
      // A weak secret in .dev.vars would fail checkEnvironmentVariables if loaded on cf target.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET=${SHORT_SECRET}\n`,
      );

      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_D1_DATABASE",
        "INSIGHTFLARE_D1_DATABASE_NAME",
        "D1_DATABASE_NAME",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "BOOTSTRAP_ADMIN_PASSWORD",
        "DEMO_MODE",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const result = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--allow-remote",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("build.ts, publish.ts, and flattened generated deploy artifacts", () => {
  it("forwards --database, --dry-run, and --allow-remote only when set in build.ts prebuildArgs", () => {
    const defaultArgs = prebuildArgs(parseCommonOptions(["--target", "cf"]));
    expect(defaultArgs).not.toContain("--database");
    expect(defaultArgs).not.toContain("--dry-run");
    expect(defaultArgs).not.toContain("--allow-remote");

    const explicitArgs = prebuildArgs(
      parseCommonOptions([
        "--target",
        "cf",
        "--env",
        "ravelloh",
        "--database",
        "DB",
        "--dry-run",
        "--allow-remote",
      ]),
    );
    expect(explicitArgs).toContain("--database");
    expect(explicitArgs[explicitArgs.indexOf("--database") + 1]).toBe("DB");
    expect(explicitArgs).toContain("--env");
    expect(explicitArgs).toContain("--dry-run");
    expect(explicitArgs).toContain("--allow-remote");
  });

  it("forwards --skip-prebuild and --skip-sdk in publish.ts buildArgs while preserving other build flags", () => {
    const defaultArgs = buildArgs(parseCommonOptions(["--target", "cf"]));
    expect(defaultArgs).not.toContain("--database");
    expect(defaultArgs).not.toContain("--env");
    expect(defaultArgs).not.toContain("--dry-run");
    expect(defaultArgs).not.toContain("--allow-remote");
    expect(defaultArgs).not.toContain("--skip-prebuild");
    expect(defaultArgs).not.toContain("--skip-sdk");

    const skipPrebuildOnly = buildArgs(
      parseCommonOptions(["--target", "cf", "--skip-prebuild"]),
    );
    expect(skipPrebuildOnly).toContain("--skip-prebuild");
    expect(skipPrebuildOnly).not.toContain("--skip-sdk");

    const skipSdkOnly = buildArgs(
      parseCommonOptions(["--target", "cf", "--skip-sdk"]),
    );
    expect(skipSdkOnly).not.toContain("--skip-prebuild");
    expect(skipSdkOnly).toContain("--skip-sdk");

    const bothAndExplicit = buildArgs(
      parseCommonOptions([
        "--target",
        "cf",
        "--config",
        "wrangler.custom.toml",
        "--database",
        "DB",
        "--env",
        "staging",
        "--dry-run",
        "--allow-remote",
        "--skip-prebuild",
        "--skip-sdk",
      ]),
    );
    expect(bothAndExplicit[bothAndExplicit.indexOf("--target") + 1]).toBe("cf");
    expect(bothAndExplicit[bothAndExplicit.indexOf("--config") + 1]).toBe(
      "wrangler.custom.toml",
    );
    expect(bothAndExplicit[bothAndExplicit.indexOf("--database") + 1]).toBe(
      "DB",
    );
    expect(bothAndExplicit[bothAndExplicit.indexOf("--env") + 1]).toBe(
      "staging",
    );
    expect(bothAndExplicit).toContain("--dry-run");
    expect(bothAndExplicit).toContain("--allow-remote");
    expect(bothAndExplicit).toContain("--skip-prebuild");
    expect(bothAndExplicit).toContain("--skip-sdk");

    const demoArgs = buildArgs(
      parseCommonOptions(["--target", "demo", "--skip-prebuild", "--skip-sdk"]),
    );
    expect(demoArgs[demoArgs.indexOf("--target") + 1]).toBe("demo");
    expect(demoArgs[demoArgs.indexOf("--config") + 1]).toBe(
      "wrangler.demo.toml",
    );
    expect(demoArgs).toContain("--skip-prebuild");
    expect(demoArgs).toContain("--skip-sdk");
  });

  it("omits --skip-prebuild and --skip-sdk from publish.ts deployArgs while preserving deploy flags", () => {
    const argv = [
      "--target",
      "cf",
      "--public-origin",
      "https://analytics.example.org",
      "--dry-run",
      "--allow-remote",
      "--skip-prebuild",
      "--skip-sdk",
    ];
    const args = deployArgs(parseCommonOptions(argv, {}), argv, {});
    expect(args).not.toContain("--skip-prebuild");
    expect(args).not.toContain("--skip-sdk");
    expect(args[args.indexOf("--public-origin") + 1]).toBe(
      "https://analytics.example.org",
    );
    expect(args).toContain("--dry-run");
    expect(args).toContain("--allow-remote");
  });

  it("wires publishWorker skip flags through buildWorker to skip prebuild or forward --skip-sdk", async () => {
    vi.stubEnv("WORKERS_CI", "1");
    const fixture = createIsolatedWranglerFixture();
    try {
      const runPublishThroughBuild = async (publishArgv: string[]) => {
        const buildCommands: string[][] = [];
        const deployCommands: string[][] = [];
        const publishBase = createRuntime("publish", "Publish");

        await publishWorker(
          publishArgv,
          {
            ...publishBase,
            runCommand: async (_command, args) => {
              const scriptPath = args[1] ?? "";
              if (scriptPath.endsWith(path.join("scripts", "build.ts"))) {
                const buildBase = createRuntime("build", "Build");
                await buildWorker(
                  [...args.slice(2), "--skip-packages"],
                  {
                    ...buildBase,
                    runCommand: async (_cmd, buildCmdArgs) => {
                      buildCommands.push(buildCmdArgs);
                      if (
                        buildCmdArgs.some((arg) =>
                          arg.endsWith(path.join("bin", "vite.js")),
                        )
                      ) {
                        const generated = path.join(
                          fixture.dir,
                          "dist",
                          "server",
                          "wrangler.json",
                        );
                        fs.mkdirSync(path.dirname(generated), {
                          recursive: true,
                        });
                        fs.writeFileSync(
                          generated,
                          JSON.stringify({
                            d1_databases: [
                              {
                                binding: "DB",
                                database_id:
                                  "01234567-89ab-cdef-0123-456789abcdef",
                                database_name: "insightflare",
                              },
                            ],
                            durable_objects: {
                              bindings: [
                                {
                                  class_name: "TaskRunner",
                                  name: "TASK_RUNNER_DO",
                                },
                              ],
                            },
                            main: "./index.js",
                            migrations: [
                              {
                                new_sqlite_classes: ["TaskRunner"],
                                tag: "v5",
                              },
                            ],
                            name: "insightflare",
                            no_bundle: true,
                          }),
                        );
                        const assetsDir = path.join(
                          fixture.dir,
                          "dist",
                          "client",
                          "assets",
                        );
                        fs.mkdirSync(assetsDir, { recursive: true });
                        for (const locale of SUPPORTED_LOCALES) {
                          fs.writeFileSync(
                            path.join(assetsDir, `locale-${locale}-test.js`),
                            "export default {};\n",
                          );
                        }
                      }
                    },
                  },
                  {},
                  fixture.dir,
                );
              } else if (
                scriptPath.endsWith(path.join("scripts", "deploy.ts"))
              ) {
                deployCommands.push(args);
              }
            },
          },
          {},
          fixture.dir,
        );

        return { buildCommands, deployCommands };
      };

      const skipPrebuildRun = await runPublishThroughBuild([
        "--target",
        "cf",
        "--config",
        fixture.configPath,
        "--skip-prebuild",
      ]);
      expect(
        skipPrebuildRun.buildCommands.some((cmd) =>
          cmd.some((arg) => arg.endsWith(path.join("scripts", "prebuild.ts"))),
        ),
      ).toBe(false);
      expect(skipPrebuildRun.deployCommands).toHaveLength(1);
      expect(skipPrebuildRun.deployCommands[0]).not.toContain(
        "--skip-prebuild",
      );

      const skipSdkRun = await runPublishThroughBuild([
        "--target",
        "cf",
        "--config",
        fixture.configPath,
        "--skip-sdk",
      ]);
      const prebuildCmd = skipSdkRun.buildCommands.find((cmd) =>
        cmd.some((arg) => arg.endsWith(path.join("scripts", "prebuild.ts"))),
      );
      expect(prebuildCmd).toBeDefined();
      expect(prebuildCmd).toContain("--skip-sdk");
      expect(skipSdkRun.deployCommands).toHaveLength(1);
      expect(skipSdkRun.deployCommands[0]).not.toContain("--skip-sdk");

      const skipBothRun = await runPublishThroughBuild([
        "--target",
        "cf",
        "--config",
        fixture.configPath,
        "--skip-prebuild",
        "--skip-sdk",
      ]);
      expect(
        skipBothRun.buildCommands.some((cmd) =>
          cmd.some((arg) => arg.endsWith(path.join("scripts", "prebuild.ts"))),
        ),
      ).toBe(false);
      expect(skipBothRun.deployCommands).toHaveLength(1);
      expect(skipBothRun.deployCommands[0]).not.toContain("--skip-prebuild");
      expect(skipBothRun.deployCommands[0]).not.toContain("--skip-sdk");
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("tests the full publish command for local refusal, dry-run zero remote writes, --allow-remote, and CF CI named env", async () => {
    for (const marker of [
      "CF_PAGES",
      "CF_BUILD_ID",
      "CF_BUILD_TOKEN",
      "CLOUDFLARE_BUILD_ID",
      "CLOUDFLARE_BUILD_TOKEN",
      "WORKERS_CI",
    ]) {
      vi.stubEnv(marker, undefined);
    }

    const createMockPublishRuntime = () => {
      const base = createRuntime("publish", "Publish");
      const calls: string[][] = [];
      return {
        calls,
        runtime: {
          ...base,
          runCommand: async (_command: string, args: string[]) => {
            calls.push(args);
          },
        },
      };
    };

    // Routine local publish --target cf without --allow-remote must be refused before running build or deploy.
    const refused = createMockPublishRuntime();
    await expect(
      publishWorker(["--target", "cf"], refused.runtime, {}),
    ).rejects.toThrow(/--allow-remote/);
    expect(refused.calls).toHaveLength(0);

    // Local dry-run publish is allowed without --allow-remote and forwards --dry-run to both build.ts and deploy.ts.
    const dryRun = createMockPublishRuntime();
    await publishWorker(["--target", "cf", "--dry-run"], dryRun.runtime, {});
    expect(dryRun.calls).toHaveLength(2);
    expect(dryRun.calls[0]?.[1]).toMatch(/scripts[/\\]build\.ts$/);
    expect(dryRun.calls[0]).toContain("--dry-run");
    expect(dryRun.calls[0]).not.toContain("--database");
    expect(dryRun.calls[1]?.[1]).toMatch(/scripts[/\\]deploy\.ts$/);
    expect(dryRun.calls[1]).toContain("--dry-run");
    expect(dryRun.calls[1]).not.toContain("--config");
    expect(dryRun.calls[1]).not.toContain("--database");

    // Local publish with explicit --allow-remote forwards --allow-remote to both stages.
    const allowed = createMockPublishRuntime();
    await publishWorker(
      ["--target", "cf", "--allow-remote"],
      allowed.runtime,
      {},
    );
    expect(allowed.calls).toHaveLength(2);
    expect(allowed.calls[0]).toContain("--allow-remote");
    expect(allowed.calls[1]).toContain("--allow-remote");

    // In Cloudflare CI, publish works without --allow-remote and forwards --env cleanly.
    vi.stubEnv("WORKERS_CI", "1");
    const ciNamed = createMockPublishRuntime();
    await publishWorker(
      ["--target", "cf", "--env", "staging"],
      ciNamed.runtime,
      {},
    );
    expect(ciNamed.calls).toHaveLength(2);
    expect(ciNamed.calls[0]).toContain("--env");
    expect(ciNamed.calls[0]).not.toContain("--allow-remote");
    expect(ciNamed.calls[1]).toContain("--env");
    expect(ciNamed.calls[1]).not.toContain("--config");
  });

  it("handles default and named environments with flattened Vite dist/server/wrangler.json including origin seeding", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-publish-"),
    );
    try {
      const generated = path.join(root, "dist", "server", "wrangler.json");
      const sourceConfig = path.join(root, "wrangler.toml");
      fs.mkdirSync(path.dirname(generated), { recursive: true });
      fs.writeFileSync(
        sourceConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "default-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "[[routes]]",
          'pattern = "stats.example.org"',
          "custom_domain = true",
          "[env.staging]",
          'name = "insightflare-staging"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          "[[env.staging.routes]]",
          'pattern = "staging.example.org"',
          "custom_domain = true",
        ].join("\n") + "\n",
      );

      // Default environment flattened artifact
      fs.writeFileSync(
        generated,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "01234567-89ab-cdef-0123-456789abcdef",
              database_name: "default-db",
            },
          ],
          definedEnvironments: ["staging"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          name: "insightflare",
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "stats.example.org" }],
        }),
      );
      writeGeneratedArtifactProvenance({
        artifactPath: generated,
        sourceConfigPath: sourceConfig,
        target: "cf",
      });
      const defaultCalls: string[][] = [];
      await deployWorker(
        deployArgs(
          parseCommonOptions(["--target", "cf"]),
          ["--target", "cf"],
          {},
        ).slice(2),
        {
          logFilePath: path.join(root, "deploy-default.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            defaultCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(defaultCalls[0]).toEqual(["deploy", "--config", generated]);
      expect(defaultCalls[1]?.slice(0, -1)).toEqual([
        "d1",
        "execute",
        "DB",
        "--config",
        generated,
        "--remote",
        "--command",
      ]);
      expect(defaultCalls[1]?.at(-1)).toContain(
        Buffer.from("https://stats.example.org").toString("hex"),
      );

      // Default artifact with definedEnvironments: ["staging"] MUST reject named deploy before any child command
      for (const args of [
        ["--target", "cf", "--env", "staging"],
        ["--target", "cf", "--env", "staging", "--dry-run"],
      ]) {
        const mismatchCalls: string[][] = [];
        await expect(
          deployWorker(
            args,
            {
              logFilePath: path.join(root, "deploy-default-to-named.log"),
              rlog: { info: vi.fn() },
              runCommand: async (_, cmdArgs) => {
                mismatchCalls.push(cmdArgs);
              },
            },
            root,
          ),
        ).rejects.toThrow(/targetEnvironment is unset/);
        expect(mismatchCalls).toHaveLength(0);
      }

      // Inherited CLOUDFLARE_ENV=staging against default artifact MUST also reject before any child command
      vi.stubEnv("CLOUDFLARE_ENV", "staging");
      const envMismatchCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf"],
          {
            logFilePath: path.join(root, "deploy-cfenv-mismatch.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, cmdArgs) => {
              envMismatchCalls.push(cmdArgs);
            },
          },
          root,
        ),
      ).rejects.toThrow(/targetEnvironment is unset/);
      expect(envMismatchCalls).toHaveLength(0);

      // Named environment flattened artifact (produced by vite build with CLOUDFLARE_ENV=staging)
      fs.writeFileSync(
        generated,
        JSON.stringify({
          analytics_engine_datasets: [{ binding: "AE" }],
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          name: "insightflare-staging",
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
        }),
      );
      writeGeneratedArtifactProvenance({
        artifactPath: generated,
        envName: "staging",
        sourceConfigPath: sourceConfig,
        target: "cf",
      });
      const namedCalls: Array<{
        args: string[];
        cloudflareEnv: string | undefined;
      }> = [];
      let failFirstWithAe = true;
      await deployWorker(
        deployArgs(
          parseCommonOptions(["--target", "cf", "--env", "staging"]),
          ["--target", "cf", "--env", "staging"],
          {},
        ).slice(2),
        {
          logFilePath: path.join(root, "deploy-named.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args, env) => {
            namedCalls.push({
              args: args.slice(1),
              cloudflareEnv: env.CLOUDFLARE_ENV,
            });
            if (failFirstWithAe) {
              failFirstWithAe = false;
              throw new Error("[code: 10089]");
            }
          },
        },
        root,
      );
      const fallback = path.join(
        root,
        "dist",
        "server",
        "wrangler.ae-disabled.json",
      );
      expect(namedCalls[0]).toEqual({
        args: ["deploy", "--config", generated],
        cloudflareEnv: undefined,
      });
      expect(namedCalls[1]).toEqual({
        args: ["deploy", "--config", fallback],
        cloudflareEnv: undefined,
      });
      expect(namedCalls[2]?.args.slice(0, -1)).toEqual([
        "d1",
        "execute",
        "DB",
        "--config",
        fallback,
        "--remote",
        "--command",
      ]);
      expect(namedCalls[2]?.cloudflareEnv).toBeUndefined();
      expect(namedCalls[2]?.args.at(-1)).toContain(
        Buffer.from("https://staging.example.org").toString("hex"),
      );

      // Matching named artifact in --dry-run runs only wrangler deploy --dry-run (zero D1 mutations)
      const dryNamedCalls: string[][] = [];
      await deployWorker(
        ["--target", "cf", "--env", "staging", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-named-dry.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            dryNamedCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(dryNamedCalls).toEqual([
        ["deploy", "--config", generated, "--dry-run"],
      ]);

      // Staging A -> Staging B (preview / unknown) MUST be rejected before any remote child command
      for (const wrongEnv of ["preview", "unknown"]) {
        const wrongCalls: string[][] = [];
        await expect(
          deployWorker(
            ["--target", "cf", "--env", wrongEnv],
            {
              logFilePath: path.join(root, `deploy-${wrongEnv}.log`),
              rlog: { info: vi.fn() },
              runCommand: async (_, cmdArgs) => {
                wrongCalls.push(cmdArgs);
              },
            },
            root,
          ),
        ).rejects.toThrow(
          new RegExp(`environment "staging", not "${wrongEnv}"`),
        );
        expect(wrongCalls).toHaveLength(0);
      }

      // Staging artifact -> default deploy (no --env / no CLOUDFLARE_ENV) MUST be rejected before any child command
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const defaultOnNamedCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf"],
          {
            logFilePath: path.join(root, "deploy-named-to-default.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, cmdArgs) => {
              defaultOnNamedCalls.push(cmdArgs);
            },
          },
          root,
        ),
      ).rejects.toThrow(/environment "staging", not the default environment/);
      expect(defaultOnNamedCalls).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates real Vite + @cloudflare/vite-plugin generated dist/server/wrangler.json output shape", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-real-vite-"),
    );
    try {
      fs.writeFileSync(
        path.join(root, "index.html"),
        "<!doctype html><html><body></body></html>\n",
      );
      fs.writeFileSync(
        path.join(root, "worker.ts"),
        'export class TaskRunner {}\nexport default { fetch() { return new Response("ok"); } };\n',
      );
      const configPath = path.join(root, "wrangler.toml");
      fs.writeFileSync(
        configPath,
        [
          'name = "test-app"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "default-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "[[routes]]",
          'pattern = "default.example.org"',
          "custom_domain = true",
          "[env.staging]",
          'name = "test-app-staging"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          "[[env.staging.routes]]",
          'pattern = "staging.example.org"',
          "custom_domain = true",
          "[env.preview]",
          'name = "test-app-preview"',
          "[[env.preview.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.preview.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.preview.d1_databases]]",
          'binding = "DB"',
          'database_name = "preview-db"',
          'database_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"',
        ].join("\n"),
      );

      const generated = path.join(root, "dist", "server", "wrangler.json");

      // 1. Build real default artifact with @cloudflare/vite-plugin
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const defaultBuilder = await createBuilder({
        configFile: false,
        logLevel: "silent",
        plugins: [
          cloudflare({ configPath, viteEnvironment: { name: "server" } }),
        ],
        root,
      });
      await defaultBuilder.buildApp();
      writeGeneratedArtifactProvenance({
        artifactPath: generated,
        sourceConfigPath: configPath,
        target: "cf",
      });

      const defaultArtifact = JSON.parse(fs.readFileSync(generated, "utf8"));
      expect(defaultArtifact.no_bundle).toBe(true);
      expect(defaultArtifact.definedEnvironments).toEqual([
        "staging",
        "preview",
      ]);
      expect(defaultArtifact.targetEnvironment).toBeUndefined();

      // Default real artifact rejects --env staging before any child command
      const blockedDefaultCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--env", "staging"],
          {
            logFilePath: path.join(root, "real-default-blocked.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedDefaultCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/targetEnvironment is unset/);
      expect(blockedDefaultCalls).toHaveLength(0);

      // Default real artifact accepts default deploy
      const okDefaultCalls: string[][] = [];
      await deployWorker(
        ["--target", "cf"],
        {
          logFilePath: path.join(root, "real-default-ok.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            okDefaultCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(okDefaultCalls[0]).toEqual(["deploy", "--config", generated]);
      expect(okDefaultCalls[1]?.at(-1)).toContain(
        Buffer.from("https://default.example.org").toString("hex"),
      );

      // 2. Build real staging artifact with CLOUDFLARE_ENV=staging
      vi.stubEnv("CLOUDFLARE_ENV", "staging");
      const stagingBuilder = await createBuilder({
        configFile: false,
        logLevel: "silent",
        plugins: [
          cloudflare({ configPath, viteEnvironment: { name: "server" } }),
        ],
        root,
      });
      await stagingBuilder.buildApp();
      writeGeneratedArtifactProvenance({
        artifactPath: generated,
        envName: "staging",
        sourceConfigPath: configPath,
        target: "cf",
      });

      const stagingArtifact = JSON.parse(fs.readFileSync(generated, "utf8"));
      expect(stagingArtifact.no_bundle).toBe(true);
      expect(stagingArtifact.definedEnvironments).toEqual([
        "staging",
        "preview",
      ]);
      expect(stagingArtifact.targetEnvironment).toBe("staging");

      // Staging real artifact rejects --env preview before any child command
      const blockedStagingCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--env", "preview"],
          {
            logFilePath: path.join(root, "real-staging-blocked.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedStagingCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/environment "staging", not "preview"/);
      expect(blockedStagingCalls).toHaveLength(0);

      // Staging real artifact accepts matching --env staging (and strips CLOUDFLARE_ENV)
      const okStagingCalls: Array<{
        args: string[];
        cloudflareEnv: string | undefined;
      }> = [];
      await deployWorker(
        ["--target", "cf", "--env", "staging"],
        {
          logFilePath: path.join(root, "real-staging-ok.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args, env) => {
            okStagingCalls.push({
              args: args.slice(1),
              cloudflareEnv: env.CLOUDFLARE_ENV,
            });
          },
        },
        root,
      );
      expect(okStagingCalls[0]).toEqual({
        args: ["deploy", "--config", generated],
        cloudflareEnv: undefined,
      });
      expect(okStagingCalls[1]?.cloudflareEnv).toBeUndefined();
      expect(okStagingCalls[1]?.args.at(-1)).toContain(
        Buffer.from("https://staging.example.org").toString("hex"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates flattened artifact metadata across explicit --config and INSIGHTFLARE_WRANGLER_CONFIG paths", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-explicit-artifact-"),
    );
    try {
      const releaseStaging = path.join(
        root,
        "release",
        "server",
        "wrangler.json",
      );
      const customDefault = path.join(root, "release", "default-artifact.json");
      const malformedMixed = path.join(root, "release", "mixed-artifact.json");
      fs.mkdirSync(path.dirname(releaseStaging), { recursive: true });

      fs.writeFileSync(
        releaseStaging,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
          topLevelName: "insightflare",
        }),
      );
      fs.writeFileSync(
        customDefault,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "01234567-89ab-cdef-0123-456789abcdef",
              database_name: "default-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "stats.example.org" }],
          topLevelName: "insightflare",
        }),
      );
      fs.writeFileSync(
        malformedMixed,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          env: {
            staging: {
              name: "insightflare-staging",
            },
          },
          targetEnvironment: "staging",
        }),
      );

      for (const selector of ["cli", "env"] as const) {
        const select = (
          configFile: string,
          extraArgs: string[] = [],
        ): string[] => {
          vi.stubEnv("CLOUDFLARE_ENV", undefined);
          vi.stubEnv("INSIGHTFLARE_ENV", undefined);
          if (selector === "env") {
            vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", configFile);
            return ["--target", "cf", ...extraArgs];
          }
          vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);
          return ["--target", "cf", "--config", configFile, ...extraArgs];
        };

        // 1. Named artifact deployed without --env (default requested) -> fail closed, 0 child calls
        for (const extra of [[], ["--dry-run"]]) {
          const calls: string[][] = [];
          await expect(
            deployWorker(
              select(releaseStaging, extra),
              {
                logFilePath: path.join(root, `${selector}-named-default.log`),
                rlog: { info: vi.fn() },
                runCommand: async (_, args) => {
                  calls.push(args);
                },
              },
              root,
            ),
          ).rejects.toThrow(/environment "staging", not the default/);
          expect(calls).toHaveLength(0);
        }

        // 2. Named artifact deployed with another --env (staging vs preview) -> fail closed, 0 child calls
        const wrongEnvCalls: string[][] = [];
        await expect(
          deployWorker(
            select(releaseStaging, ["--env", "preview"]),
            {
              logFilePath: path.join(root, `${selector}-named-other.log`),
              rlog: { info: vi.fn() },
              runCommand: async (_, args) => {
                wrongEnvCalls.push(args);
              },
            },
            root,
          ),
        ).rejects.toThrow(/environment "staging", not "preview"/);
        expect(wrongEnvCalls).toHaveLength(0);

        // 3. Default artifact (custom filename) deployed with --env staging -> fail closed, 0 child calls
        const defaultToNamedCalls: string[][] = [];
        await expect(
          deployWorker(
            select(customDefault, ["--env", "staging"]),
            {
              logFilePath: path.join(root, `${selector}-default-named.log`),
              rlog: { info: vi.fn() },
              runCommand: async (_, args) => {
                defaultToNamedCalls.push(args);
              },
            },
            root,
          ),
        ).rejects.toThrow(/targetEnvironment is unset/);
        expect(defaultToNamedCalls).toHaveLength(0);

        // 4. Matching named artifact succeeds, strips --env / CLOUDFLARE_ENV, and seeds staging origin
        const matchingCalls: Array<{
          args: string[];
          cloudflareEnv: string | undefined;
        }> = [];
        await deployWorker(
          select(releaseStaging, ["--env", "staging"]),
          {
            logFilePath: path.join(root, `${selector}-matching-staging.log`),
            rlog: { info: vi.fn() },
            runCommand: async (_, args, env) => {
              matchingCalls.push({
                args: args.slice(1),
                cloudflareEnv: env.CLOUDFLARE_ENV,
              });
            },
          },
          root,
        );
        expect(matchingCalls[0]).toEqual({
          args: ["deploy", "--config", releaseStaging],
          cloudflareEnv: undefined,
        });
        expect(matchingCalls[1]?.cloudflareEnv).toBeUndefined();
        expect(matchingCalls[1]?.args.slice(0, -1)).toEqual([
          "d1",
          "execute",
          "DB",
          "--config",
          releaseStaging,
          "--remote",
          "--command",
        ]);
        expect(matchingCalls[1]?.args.at(-1)).toContain(
          Buffer.from("https://staging.example.org").toString("hex"),
        );

        // 5. Matching named artifact with --dry-run runs only wrangler deploy --dry-run (zero D1 writes)
        const dryCalls: string[][] = [];
        await deployWorker(
          select(releaseStaging, ["--env", "staging", "--dry-run"]),
          {
            logFilePath: path.join(root, `${selector}-matching-dry.log`),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              dryCalls.push(args.slice(1));
            },
          },
          root,
        );
        expect(dryCalls).toEqual([
          ["deploy", "--config", releaseStaging, "--dry-run"],
        ]);

        // 6. Malformed config with both flattened metadata and env sections fails closed
        const mixedCalls: string[][] = [];
        await expect(
          deployWorker(
            select(malformedMixed, ["--env", "staging"]),
            {
              logFilePath: path.join(root, `${selector}-mixed.log`),
              rlog: { info: vi.fn() },
              runCommand: async (_, args) => {
                mixedCalls.push(args);
              },
            },
            root,
          ),
        ).rejects.toThrow(/both flattened artifact metadata and env sections/);
        expect(mixedCalls).toHaveLength(0);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("binds dist/server/wrangler.json to the exact custom .toml/.jsonc source target, rejects stale/mismatched same-env artifacts, preserves explicit flattened artifacts and --public-origin, and integrates #403 TaskRunner checks", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-custom-source-config-"),
    );
    try {
      fs.writeFileSync(
        path.join(root, "index.html"),
        "<!doctype html><html><body></body></html>\n",
      );
      fs.writeFileSync(
        path.join(root, "worker.ts"),
        'export class TaskRunner {}\nexport default { fetch() { return new Response("ok"); } };\n',
      );

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const defaultWrangler = path.join(root, "wrangler.toml");
      const alphaToml = path.join(root, "wrangler.alpha.toml");
      const betaJsonc = path.join(root, "wrangler.beta.jsonc");
      const missingTaskRunnerToml = path.join(
        root,
        "wrangler.missing-task-runner.toml",
      );
      const disabledCronJsonc = path.join(root, "wrangler.disabled-cron.jsonc");
      const externalFlattened = path.join(
        root,
        "release",
        "server",
        "wrangler.json",
      );
      const missingConfig = path.join(root, "does-not-exist.toml");
      fs.mkdirSync(path.dirname(externalFlattened), { recursive: true });

      const buildRealArtifact = async (
        sourceConfig: string,
        envName: string | undefined,
        target: "cf" | "demo" = "cf",
        writeProvenance = true,
      ) => {
        vi.stubEnv("CLOUDFLARE_ENV", envName);
        const builder = await createBuilder({
          configFile: false,
          logLevel: "silent",
          plugins: [
            cloudflare({
              configPath: sourceConfig,
              viteEnvironment: { name: "server" },
            }),
          ],
          root,
        });
        await builder.buildApp();
        if (writeProvenance) {
          writeGeneratedArtifactProvenance({
            artifactPath: generated,
            envName,
            sourceConfigPath: sourceConfig,
            target,
          });
        }
      };

      fs.writeFileSync(
        defaultWrangler,
        [
          'name = "insightflare-default"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[env.staging]",
          'name = "insightflare-default-staging"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "default-staging-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "[[env.staging.routes]]",
          'pattern = "default-staging.example.org"',
          "custom_domain = true",
        ].join("\n") + "\n",
      );

      // Target A (.toml): staging -> insightflare-alpha-staging / alpha-staging-db / alpha-staging.example.org
      const alphaTomlContent =
        [
          'name = "insightflare-alpha"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "alpha-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "[[routes]]",
          'pattern = "alpha.example.org"',
          "custom_domain = true",
          "[env.staging]",
          'name = "insightflare-alpha-staging"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "alpha-staging-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          "[[env.staging.routes]]",
          'pattern = "alpha-staging.example.org"',
          "custom_domain = true",
        ].join("\n") + "\n";
      fs.writeFileSync(alphaToml, alphaTomlContent);

      // Target B (.jsonc): SAME env name "staging", DIFFERENT Worker, DB, and custom domain
      fs.writeFileSync(
        betaJsonc,
        `{
  // Custom source JSONC config with distinct staging target
  "name": "insightflare-beta",
  "main": "worker.ts",
  "compatibility_date": "2026-03-01",
  "durable_objects": {
    "bindings": [{ "name": "TASK_RUNNER_DO", "class_name": "TaskRunner" }]
  },
  "migrations": [{ "tag": "v5", "new_sqlite_classes": ["TaskRunner"] }],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "beta-db",
      "database_id": "11111111-1111-1111-1111-111111111111"
    }
  ],
  "routes": [{ "pattern": "beta.example.org", "custom_domain": true }],
  "env": {
    "staging": {
      "name": "insightflare-beta-staging",
      "durable_objects": {
        "bindings": [{ "name": "TASK_RUNNER_DO", "class_name": "TaskRunner" }]
      },
      "migrations": [{ "tag": "v5", "new_sqlite_classes": ["TaskRunner"] }],
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "beta-staging-db",
          "database_id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
        }
      ],
      "routes": [
        { "pattern": "beta-staging.example.org", "custom_domain": true }
      ]
    }
  }
}\n`,
      );

      // Target C (.toml): same env name "staging", missing TASK_RUNNER_DO (#403)
      fs.writeFileSync(
        missingTaskRunnerToml,
        [
          'name = "insightflare-no-runner"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[env.staging]",
          'name = "insightflare-no-runner-staging"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "no-runner-staging-db"',
          'database_id = "cccccccc-cccc-cccc-cccc-cccccccccccc"',
          "[[env.staging.routes]]",
          'pattern = "no-runner-staging.example.org"',
          "custom_domain = true",
        ].join("\n") + "\n",
      );

      // Target D (.jsonc): same env name "staging", DISABLE_CRON_TASKS = "1" (#403 opt-out)
      fs.writeFileSync(
        disabledCronJsonc,
        `{
  "name": "insightflare-cron-off",
  "main": "worker.ts",
  "compatibility_date": "2026-03-01",
  "env": {
    "staging": {
      "name": "insightflare-cron-off-staging",
      "vars": { "DISABLE_CRON_TASKS": "1" },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "cron-off-staging-db",
          "database_id": "dddddddd-dddd-dddd-dddd-dddddddddddd"
        }
      ],
      "routes": [
        { "pattern": "cron-off-staging.example.org", "custom_domain": true }
      ]
    }
  }
}\n`,
      );

      fs.writeFileSync(
        externalFlattened,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
              database_name: "release-db",
            },
          ],
          definedEnvironments: ["staging"],
          durable_objects: {
            bindings: [{ class_name: "TaskRunner", name: "TASK_RUNNER_DO" }],
          },
          main: "./index.js",
          migrations: [{ new_sqlite_classes: ["TaskRunner"], tag: "v5" }],
          name: "insightflare-release-staging",
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "release.example.org" }],
          targetEnvironment: "staging",
          topLevelName: "insightflare-release",
        }),
      );

      // 1. Build real artifact from alphaToml (staging)
      await buildRealArtifact(alphaToml, "staging");

      // Direct deploy against matching alphaToml succeeds via both --config and INSIGHTFLARE_WRANGLER_CONFIG
      for (const selector of ["cli", "env"] as const) {
        vi.stubEnv("CLOUDFLARE_ENV", undefined);
        vi.stubEnv("INSIGHTFLARE_ENV", undefined);
        const argv =
          selector === "env"
            ? (vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", alphaToml),
              ["--target", "cf", "--env", "staging"])
            : (vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined),
              ["--target", "cf", "--config", alphaToml, "--env", "staging"]);
        const calls: Array<{
          args: string[];
          cloudflareEnv: string | undefined;
        }> = [];
        await deployWorker(
          argv,
          {
            logFilePath: path.join(root, `alpha-${selector}.log`),
            rlog: { info: vi.fn() },
            runCommand: async (_, args, env) => {
              calls.push({
                args: args.slice(1),
                cloudflareEnv: env.CLOUDFLARE_ENV,
              });
            },
          },
          root,
        );
        expect(calls[0]).toEqual({
          args: ["deploy", "--config", generated],
          cloudflareEnv: undefined,
        });
        expect(calls[0]?.args).not.toContain("--minify");
        expect(calls[1]?.args.slice(0, -1)).toEqual([
          "d1",
          "execute",
          "DB",
          "--config",
          generated,
          "--remote",
          "--command",
        ]);
        expect(calls[1]?.args.at(-1)).toContain(
          Buffer.from("https://alpha-staging.example.org").toString("hex"),
        );
      }

      // 2. Direct deploy with --public-origin overrides seeded origin while staying bound to alphaToml
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);
      const overrideOriginCalls: string[][] = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          alphaToml,
          "--env",
          "staging",
          "--public-origin",
          "https://override-alpha.example.org",
        ],
        {
          logFilePath: path.join(root, "alpha-public-origin.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            overrideOriginCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(overrideOriginCalls[1]?.at(-1)).toContain(
        Buffer.from("https://override-alpha.example.org").toString("hex"),
      );

      // 3. WRONG-TARGET REGRESSION GUARD: betaJsonc has SAME env name "staging" but different Worker/DB/origin.
      // Must be rejected BEFORE any deploy or D1 seed side effect!
      for (const selector of ["cli", "env"] as const) {
        vi.stubEnv("CLOUDFLARE_ENV", undefined);
        vi.stubEnv("INSIGHTFLARE_ENV", undefined);
        const argv =
          selector === "env"
            ? (vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", betaJsonc),
              ["--target", "cf", "--env", "staging"])
            : (vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined),
              ["--target", "cf", "--config", betaJsonc, "--env", "staging"]);
        const wrongTargetCalls: string[][] = [];
        await expect(
          deployWorker(
            argv,
            {
              logFilePath: path.join(root, `beta-wrong-target-${selector}.log`),
              rlog: { info: vi.fn() },
              runCommand: async (_, args) => {
                wrongTargetCalls.push(args);
              },
            },
            root,
          ),
        ).rejects.toThrow(/was built from/);
        expect(wrongTargetCalls).toHaveLength(0);
      }

      // Default deploy (no --config) while dist/server/wrangler.json belongs to alphaToml must also fail closed
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);
      const implicitDefaultCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--env", "staging"],
          {
            logFilePath: path.join(root, "implicit-default-mismatch.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              implicitDefaultCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/was built from/);
      expect(implicitDefaultCalls).toHaveLength(0);

      // #403 integration: missingTaskRunnerToml against alphaToml's artifact fails for wrong source (not silently accepting alphaToml's TASK_RUNNER_DO)
      const wrongSourceRunnerCalls: string[][] = [];
      await expect(
        deployWorker(
          [
            "--target",
            "cf",
            "--config",
            missingTaskRunnerToml,
            "--env",
            "staging",
          ],
          {
            logFilePath: path.join(root, "wrong-source-runner.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              wrongSourceRunnerCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/was built from/);
      expect(wrongSourceRunnerCalls).toHaveLength(0);

      // 4. Stale artifact: editing alphaToml after build rejects before any side effect
      fs.writeFileSync(
        alphaToml,
        alphaTomlContent.replace(
          "alpha-staging.example.org",
          "alpha-edited.example.org",
        ),
      );
      const staleCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", alphaToml, "--env", "staging"],
          {
            logFilePath: path.join(root, "stale-source.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              staleCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/changed after/);
      expect(staleCalls).toHaveLength(0);
      fs.writeFileSync(alphaToml, alphaTomlContent);

      // 5. Missing provenance metadata rejects before any side effect
      fs.rmSync(generatedArtifactProvenancePath(generated));
      const noProvenanceCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", alphaToml, "--env", "staging"],
          {
            logFilePath: path.join(root, "no-provenance.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              noProvenanceCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/no build provenance/);
      expect(noProvenanceCalls).toHaveLength(0);

      // 6. Build real artifact from betaJsonc (staging) -> betaJsonc deploys and seeds beta-staging.example.org, alphaToml is rejected!
      await buildRealArtifact(betaJsonc, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const betaCalls: string[][] = [];
      await deployWorker(
        ["--target", "cf", "--config", betaJsonc, "--env", "staging"],
        {
          logFilePath: path.join(root, "beta-ok.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            betaCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(betaCalls[0]).toEqual(["deploy", "--config", generated]);
      expect(betaCalls[1]?.at(-1)).toContain(
        Buffer.from("https://beta-staging.example.org").toString("hex"),
      );
      expect(betaCalls[1]?.at(-1)).not.toContain(
        Buffer.from("https://alpha-staging.example.org").toString("hex"),
      );

      const alphaRejectedAfterBetaCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", alphaToml, "--env", "staging"],
          {
            logFilePath: path.join(root, "alpha-rejected-after-beta.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              alphaRejectedAfterBetaCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/was built from/);
      expect(alphaRejectedAfterBetaCalls).toHaveLength(0);

      // 7. #403 integration on matching custom artifacts: missing TASK_RUNNER_DO fails closed; DISABLE_CRON_TASKS = "1" passes
      await buildRealArtifact(missingTaskRunnerToml, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const missingRunnerCalls: string[][] = [];
      await expect(
        deployWorker(
          [
            "--target",
            "cf",
            "--config",
            missingTaskRunnerToml,
            "--env",
            "staging",
          ],
          {
            logFilePath: path.join(root, "missing-runner-matching.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              missingRunnerCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(
        /TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/,
      );
      expect(missingRunnerCalls).toHaveLength(0);

      await buildRealArtifact(disabledCronJsonc, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const cronOffCalls: string[][] = [];
      await deployWorker(
        ["--target", "cf", "--config", disabledCronJsonc, "--env", "staging"],
        {
          logFilePath: path.join(root, "cron-off-matching.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            cronOffCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(cronOffCalls[0]).toEqual(["deploy", "--config", generated]);
      expect(cronOffCalls[1]?.at(-1)).toContain(
        Buffer.from("https://cron-off-staging.example.org").toString("hex"),
      );

      // 8. Explicit prebuilt flattened JSON artifact still overrides dist/server/wrangler.json and honors --public-origin
      const overrideCalls: Array<{
        args: string[];
        cloudflareEnv: string | undefined;
      }> = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          externalFlattened,
          "--env",
          "staging",
          "--public-origin",
          "https://release-override.example.org",
        ],
        {
          logFilePath: path.join(root, "explicit-flattened-override.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args, env) => {
            overrideCalls.push({
              args: args.slice(1),
              cloudflareEnv: env.CLOUDFLARE_ENV,
            });
          },
        },
        root,
      );
      expect(overrideCalls[0]).toEqual({
        args: ["deploy", "--config", externalFlattened],
        cloudflareEnv: undefined,
      });
      expect(overrideCalls[1]?.args.at(-1)).toContain(
        Buffer.from("https://release-override.example.org").toString("hex"),
      );

      // 9. End-to-end publishWorker (Stage 1 buildWorker -> Stage 2 deployWorker) for both .toml and .jsonc with --public-origin
      vi.stubEnv("WORKERS_CI", "1");
      for (const [label, sourceConfig, expectedOrigin] of [
        ["toml", alphaToml, "https://publish-alpha.example.org"],
        ["jsonc", betaJsonc, "https://publish-beta.example.org"],
      ] as const) {
        const wranglerCalls: string[][] = [];
        const publishBase = createRuntime("publish", "Publish");
        await publishWorker(
          [
            "--target",
            "cf",
            "--config",
            sourceConfig,
            "--env",
            "staging",
            "--public-origin",
            expectedOrigin,
          ],
          {
            ...publishBase,
            runCommand: async (_command, args) => {
              const scriptPath = args[1] ?? "";
              if (scriptPath.endsWith(path.join("scripts", "build.ts"))) {
                const buildBase = createRuntime("build", "Build");
                await buildWorker(
                  [...args.slice(2), "--skip-packages", "--skip-prebuild"],
                  {
                    ...buildBase,
                    runCommand: async (_cmd, buildCmdArgs, buildCmdEnv) => {
                      if (
                        buildCmdArgs.some((arg) =>
                          arg.endsWith(path.join("bin", "vite.js")),
                        )
                      ) {
                        const cfg =
                          buildCmdEnv?.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH ??
                          sourceConfig;
                        const envName = buildCmdEnv?.CLOUDFLARE_ENV;
                        await buildRealArtifact(cfg, envName, "cf", false);
                        const assetsDir = path.join(
                          root,
                          "dist",
                          "client",
                          "assets",
                        );
                        fs.mkdirSync(assetsDir, { recursive: true });
                        for (const locale of SUPPORTED_LOCALES) {
                          fs.writeFileSync(
                            path.join(assetsDir, `locale-${locale}-test.js`),
                            "export default {};\n",
                          );
                        }
                      }
                    },
                  },
                  {},
                  root,
                );
              } else if (
                scriptPath.endsWith(path.join("scripts", "deploy.ts"))
              ) {
                vi.stubEnv("CLOUDFLARE_ENV", undefined);
                vi.stubEnv("INSIGHTFLARE_ENV", undefined);
                await deployWorker(
                  args.slice(2),
                  {
                    logFilePath: path.join(root, `publish-deploy-${label}.log`),
                    rlog: { info: vi.fn() },
                    runCommand: async (_cmd, deployCmdArgs) => {
                      wranglerCalls.push(deployCmdArgs.slice(1));
                    },
                  },
                  root,
                );
              }
            },
          },
          {},
          root,
        );
        expect(wranglerCalls[0]).toEqual(["deploy", "--config", generated]);
        expect(wranglerCalls[1]?.at(-1)).toContain(
          Buffer.from(expectedOrigin).toString("hex"),
        );
      }

      // Invalid --public-origin in publishWorker fails before Stage 1 (build/migrations)
      const invalidOriginCalls: string[][] = [];
      const invalidPublishBase = createRuntime("publish", "Publish");
      await expect(
        publishWorker(
          [
            "--target",
            "cf",
            "--config",
            alphaToml,
            "--public-origin",
            "http://not-https.example.org",
          ],
          {
            ...invalidPublishBase,
            runCommand: async (_command, args) => {
              invalidOriginCalls.push(args);
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/Expected --public-origin https:\/\/hostname/);
      expect(invalidOriginCalls).toHaveLength(0);

      // 10. Missing --config path must not fall back to dist/server/wrangler.json
      const missingCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", missingConfig, "--env", "staging"],
          {
            logFilePath: path.join(root, "missing-config.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              missingCalls.push(args.slice(1));
            },
          },
          root,
        ),
      ).rejects.toThrow();
      expect(missingCalls).toHaveLength(0);

      const missingDryRunCalls: string[][] = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          missingConfig,
          "--env",
          "staging",
          "--dry-run",
        ],
        {
          logFilePath: path.join(root, "missing-config-dry.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            missingDryRunCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(missingDryRunCalls).toEqual([
        [
          "deploy",
          "--config",
          missingConfig,
          "--env",
          "staging",
          "--dry-run",
          "--minify",
        ],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("supports genuine Vite build -> stubbed deploy for named environments inheriting root route/routes and explicit env routes:[] override", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-route-inherit-vite-"),
    );
    try {
      fs.writeFileSync(
        path.join(root, "index.html"),
        "<!doctype html><html><body></body></html>\n",
      );
      fs.writeFileSync(
        path.join(root, "worker.ts"),
        'export class TaskRunner {}\nexport default { fetch() { return new Response("ok"); } };\n',
      );

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const inheritedRoutesToml = path.join(
        root,
        "wrangler.inherited-routes.toml",
      );
      const inheritedSingleRouteToml = path.join(
        root,
        "wrangler.inherited-route.toml",
      );
      const emptyRoutesOverrideJsonc = path.join(
        root,
        "wrangler.empty-routes.jsonc",
      );
      const inheritedMissingRunnerToml = path.join(
        root,
        "wrangler.inherited-no-runner.toml",
      );

      const buildRealArtifact = async (
        sourceConfig: string,
        envName: string | undefined,
      ) => {
        vi.stubEnv("CLOUDFLARE_ENV", envName);
        const builder = await createBuilder({
          configFile: false,
          logLevel: "silent",
          plugins: [
            cloudflare({
              configPath: sourceConfig,
              viteEnvironment: { name: "server" },
            }),
          ],
          root,
        });
        await builder.buildApp();
        writeGeneratedArtifactProvenance({
          artifactPath: generated,
          envName,
          sourceConfigPath: sourceConfig,
          target: "cf",
        });
      };

      // 1. Root routes inherited by env.staging (env.staging omits routes)
      fs.writeFileSync(
        inheritedRoutesToml,
        [
          'name = "insightflare-inherit"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[[routes]]",
          'pattern = "staging.example.com"',
          "custom_domain = true",
          "[env.staging]",
          'name = "staging-worker"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
        ].join("\n") + "\n",
      );

      // 2. Root single `route` inherited by env.staging (env.staging omits route)
      fs.writeFileSync(
        inheritedSingleRouteToml,
        [
          'name = "insightflare-inherit-single"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          'route = { pattern = "single-staging.example.com", custom_domain = true }',
          "[env.staging]",
          'name = "staging-single-worker"',
          "[[env.staging.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.staging.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-single-db"',
          'database_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"',
        ].join("\n") + "\n",
      );

      // 3. Root routes overridden by explicit env.staging.routes = []
      fs.writeFileSync(
        emptyRoutesOverrideJsonc,
        `{
  "name": "insightflare-empty-override",
  "main": "worker.ts",
  "compatibility_date": "2026-03-01",
  "routes": [{ "pattern": "staging.example.com", "custom_domain": true }],
  "env": {
    "staging": {
      "name": "staging-worker",
      "routes": [],
      "durable_objects": {
        "bindings": [{ "name": "TASK_RUNNER_DO", "class_name": "TaskRunner" }]
      },
      "migrations": [{ "tag": "v5", "new_sqlite_classes": ["TaskRunner"] }],
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "staging-db",
          "database_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        }
      ]
    }
  }
}\n`,
      );

      // 4. Inherited root routes but missing TASK_RUNNER_DO (#403 must still reject)
      fs.writeFileSync(
        inheritedMissingRunnerToml,
        [
          'name = "insightflare-inherit-no-runner"',
          'main = "worker.ts"',
          'compatibility_date = "2026-03-01"',
          "[[routes]]",
          'pattern = "staging.example.com"',
          "custom_domain = true",
          "[env.staging]",
          'name = "staging-no-runner-worker"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
        ].join("\n") + "\n",
      );

      // Build + stubbed deploy for inherited root routes
      await buildRealArtifact(inheritedRoutesToml, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const inheritedArtifact = JSON.parse(fs.readFileSync(generated, "utf8"));
      expect(inheritedArtifact.routes).toEqual([
        { custom_domain: true, pattern: "staging.example.com" },
      ]);

      const inheritedCalls: Array<{
        args: string[];
        cloudflareEnv: string | undefined;
      }> = [];
      await deployWorker(
        ["--target", "cf", "--config", inheritedRoutesToml, "--env", "staging"],
        {
          logFilePath: path.join(root, "inherited-routes.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args, env) => {
            inheritedCalls.push({
              args: args.slice(1),
              cloudflareEnv: env.CLOUDFLARE_ENV,
            });
          },
        },
        root,
      );
      expect(inheritedCalls[0]).toEqual({
        args: ["deploy", "--config", generated],
        cloudflareEnv: undefined,
      });
      expect(inheritedCalls[1]?.args.at(-1)).toContain(
        Buffer.from("https://staging.example.com").toString("hex"),
      );

      // Mismatched provenance/target (emptyRoutesOverrideJsonc against inheritedRoutesToml artifact) still fails closed
      const mismatchCalls: string[][] = [];
      await expect(
        deployWorker(
          [
            "--target",
            "cf",
            "--config",
            emptyRoutesOverrideJsonc,
            "--env",
            "staging",
          ],
          {
            logFilePath: path.join(root, "inherited-mismatch.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              mismatchCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/was built from/);
      expect(mismatchCalls).toHaveLength(0);

      // Build + stubbed deploy for inherited root `route` (singular)
      await buildRealArtifact(inheritedSingleRouteToml, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const singleRouteCalls: string[][] = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          inheritedSingleRouteToml,
          "--env",
          "staging",
        ],
        {
          logFilePath: path.join(root, "inherited-single-route.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            singleRouteCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(singleRouteCalls[0]).toEqual(["deploy", "--config", generated]);
      expect(singleRouteCalls[1]?.at(-1)).toContain(
        Buffer.from("https://single-staging.example.com").toString("hex"),
      );

      // Build + stubbed deploy for explicit env.staging.routes = [] override
      await buildRealArtifact(emptyRoutesOverrideJsonc, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const emptyOverrideArtifact = JSON.parse(
        fs.readFileSync(generated, "utf8"),
      );
      expect(emptyOverrideArtifact.routes).toEqual([]);

      const emptyOverrideCalls: string[][] = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          emptyRoutesOverrideJsonc,
          "--env",
          "staging",
        ],
        {
          logFilePath: path.join(root, "empty-routes-override.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            emptyOverrideCalls.push(args.slice(1));
          },
        },
        root,
      );
      // Explicit routes: [] suppresses inherited custom domain, so only wrangler deploy runs (no D1 origin seed)
      expect(emptyOverrideCalls).toEqual([["deploy", "--config", generated]]);

      // Explicit --public-origin still seeds D1 even when env.staging.routes = []
      const emptyWithPublicOriginCalls: string[][] = [];
      await deployWorker(
        [
          "--target",
          "cf",
          "--config",
          emptyRoutesOverrideJsonc,
          "--env",
          "staging",
          "--public-origin",
          "https://explicit-staging.example.com",
        ],
        {
          logFilePath: path.join(root, "empty-routes-public-origin.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            emptyWithPublicOriginCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(emptyWithPublicOriginCalls[0]).toEqual([
        "deploy",
        "--config",
        generated,
      ]);
      expect(emptyWithPublicOriginCalls[1]?.at(-1)).toContain(
        Buffer.from("https://explicit-staging.example.com").toString("hex"),
      );

      // #403 binding check still fails closed on an inherited-routes config missing TASK_RUNNER_DO
      await buildRealArtifact(inheritedMissingRunnerToml, "staging");
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const missingRunnerCalls: string[][] = [];
      await expect(
        deployWorker(
          [
            "--target",
            "cf",
            "--config",
            inheritedMissingRunnerToml,
            "--env",
            "staging",
          ],
          {
            logFilePath: path.join(root, "inherited-missing-runner.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              missingRunnerCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(
        /TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/,
      );
      expect(missingRunnerCalls).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("resets inherited CLOUDFLARE_ENV on direct --env= in deployWorker while failing closed on missing --env values", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-deploy-env-reset-"),
    );
    try {
      const defaultArtifact = path.join(
        root,
        "dist",
        "server",
        "wrangler.json",
      );
      const stagingArtifact = path.join(
        root,
        "release",
        "server",
        "wrangler.json",
      );
      fs.mkdirSync(path.dirname(defaultArtifact), { recursive: true });
      fs.mkdirSync(path.dirname(stagingArtifact), { recursive: true });

      const sourceConfig = path.join(root, "wrangler.toml");
      fs.writeFileSync(
        sourceConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "default-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "[[routes]]",
          'pattern = "stats.example.org"',
          "custom_domain = true",
          "[env.staging]",
          'name = "insightflare-staging"',
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        defaultArtifact,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "01234567-89ab-cdef-0123-456789abcdef",
              database_name: "default-db",
            },
          ],
          definedEnvironments: ["staging"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          name: "insightflare",
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "stats.example.org" }],
        }),
      );
      writeGeneratedArtifactProvenance({
        artifactPath: defaultArtifact,
        sourceConfigPath: sourceConfig,
        target: "cf",
      });
      fs.writeFileSync(
        stagingArtifact,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
        }),
      );

      vi.stubEnv("CLOUDFLARE_ENV", "staging");

      // Direct --env= resets inherited CLOUDFLARE_ENV=staging so default artifact deploys cleanly
      const resetDefaultCalls: Array<{
        args: string[];
        cloudflareEnv: string | undefined;
      }> = [];
      await deployWorker(
        ["--target", "cf", "--env="],
        {
          logFilePath: path.join(root, "reset-default.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args, env) => {
            resetDefaultCalls.push({
              args: args.slice(1),
              cloudflareEnv: env.CLOUDFLARE_ENV,
            });
          },
        },
        root,
      );
      expect(resetDefaultCalls[0]).toEqual({
        args: ["deploy", "--config", defaultArtifact],
        cloudflareEnv: undefined,
      });
      expect(resetDefaultCalls[1]?.cloudflareEnv).toBeUndefined();
      expect(resetDefaultCalls[1]?.args.at(-1)).toContain(
        Buffer.from("https://stats.example.org").toString("hex"),
      );

      // Direct --env= against staging artifact resets to default and fails closed before any child command
      const resetStagingCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", stagingArtifact, "--env="],
          {
            logFilePath: path.join(root, "reset-staging.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              resetStagingCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/environment "staging", not the default/);
      expect(resetStagingCalls).toHaveLength(0);

      // Dangling --env or --env followed by another flag still fails closed
      for (const badArgs of [
        ["--target", "cf", "--env"],
        ["--target", "cf", "--env", "--dry-run"],
      ]) {
        const badCalls: string[][] = [];
        await expect(
          deployWorker(
            badArgs,
            {
              logFilePath: path.join(root, "bad-env.log"),
              rlog: { info: vi.fn() },
              runCommand: async (_, args) => {
                badCalls.push(args);
              },
            },
            root,
          ),
        ).rejects.toThrow(/Expected a single value for --env/);
        expect(badCalls).toHaveLength(0);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects mismatched flattened named-env configs before any remote D1 or build/prebuild/publish child call with mock Wrangler", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-flattened-prebuild-"),
    );
    try {
      const artifactDir = path.join(root, "release", "server");
      const flattenedStaging = path.join(artifactDir, "wrangler.json");
      const mockWranglerLog = path.join(root, "mock-wrangler-calls.log");
      const mockWranglerBin = path.join(
        artifactDir,
        "node_modules",
        "wrangler",
        "bin",
        "wrangler.js",
      );
      fs.mkdirSync(path.dirname(mockWranglerBin), { recursive: true });
      fs.writeFileSync(
        flattenedStaging,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
          topLevelName: "insightflare",
        }),
      );
      fs.writeFileSync(
        mockWranglerBin,
        [
          'import fs from "node:fs";',
          `fs.appendFileSync(${JSON.stringify(mockWranglerLog)}, JSON.stringify({ args: process.argv.slice(2), cloudflareEnv: process.env.CLOUDFLARE_ENV ?? null }) + "\\n");`,
          "",
        ].join("\n"),
      );

      // Clean environment with no applicable env overrides (no D1 overrides, no CLOUDFLARE_ENV/INSIGHTFLARE_ENV).
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "CLOUDFLARE_ENV",
        "INSIGHTFLARE_ENV",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_D1_DATABASE",
        "INSIGHTFLARE_D1_DATABASE_NAME",
        "INSIGHTFLARE_STAGING_D1_DATABASE",
        "INSIGHTFLARE_STAGING_D1_DATABASE_NAME",
        "D1_DATABASE_NAME",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
      ]);
      const baseCleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const readMockWranglerCalls = () =>
        fs.existsSync(mockWranglerLog)
          ? fs
              .readFileSync(mockWranglerLog, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map(
                (line) =>
                  JSON.parse(line) as {
                    args: string[];
                    cloudflareEnv: string | null;
                  },
              )
          : [];

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      for (const selector of ["cli", "env"] as const) {
        const selectorEnv: NodeJS.ProcessEnv =
          selector === "env"
            ? {
                ...baseCleanEnv,
                INSIGHTFLARE_WRANGLER_CONFIG: flattenedStaging,
              }
            : { ...baseCleanEnv };
        const configFlags =
          selector === "cli" ? ["--config", flattenedStaging] : [];

        // 1. publishWorker rejects mismatched default/wrong env before spawning build or deploy
        for (const extraArgs of [
          ["--allow-remote"],
          ["--dry-run"],
          ["--env", "preview", "--allow-remote"],
        ]) {
          const publishCalls: string[][] = [];
          const publishRuntime = {
            ...createRuntime("publish", "Publish"),
            runCommand: async (_cmd: string, args: string[]) => {
              publishCalls.push(args);
            },
          };
          await expect(
            publishWorker(
              ["--target", "cf", ...configFlags, ...extraArgs],
              publishRuntime,
              selectorEnv,
            ),
          ).rejects.toThrow(/environment "staging"/);
          expect(publishCalls).toHaveLength(0);
        }

        // 2. buildWorker rejects mismatched default/wrong env before spawning prebuild or vite
        for (const extraArgs of [
          ["--allow-remote"],
          ["--dry-run"],
          ["--env", "preview", "--allow-remote"],
        ]) {
          const buildCalls: string[][] = [];
          const buildRuntime = {
            ...createRuntime("build", "Build"),
            runCommand: async (_cmd: string, args: string[]) => {
              buildCalls.push(args);
            },
          };
          await expect(
            buildWorker(
              ["--target", "cf", ...configFlags, ...extraArgs],
              buildRuntime,
              selectorEnv,
            ),
          ).rejects.toThrow(/environment "staging"/);
          expect(buildCalls).toHaveLength(0);
        }

        // 3. Real spawned publish.ts, build.ts, and prebuild.ts CLIs all fail closed with 0 mock Wrangler calls
        for (const [scriptName, extraArgs] of [
          ["publish.ts", ["--allow-remote"]],
          ["build.ts", ["--allow-remote", "--skip-packages"]],
          ["prebuild.ts", ["--allow-remote", "--skip-sdk"]],
          ["prebuild.ts", ["--allow-remote", "--skip-sdk", "--env", "preview"]],
        ] as const) {
          const res = spawnSync(
            process.execPath,
            [
              tsxCli,
              path.join(ROOT_DIR, "scripts", scriptName),
              "--target",
              "cf",
              ...configFlags,
              ...extraArgs,
            ],
            {
              cwd: root,
              encoding: "utf8",
              env: selectorEnv,
            },
          );
          expect(res.status, `${selector}/${scriptName}`).not.toBe(0);
          expect(res.stdout + res.stderr).toContain('environment "staging"');
        }
        expect(readMockWranglerCalls()).toHaveLength(0);

        // 4. db.ts target resolution rejects mismatched default/wrong env
        expect(() =>
          resolveDbTarget(
            parseDbOptions([
              "--target",
              "cf",
              "--action",
              "migrate",
              "--config",
              flattenedStaging,
            ]),
            selectorEnv,
          ),
        ).toThrow(/environment "staging", not the default environment/);
      }

      // 5. Matching --env staging with --dry-run preserves dry-run behavior (0 mock Wrangler calls)
      const dryRunMatched = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          flattenedStaging,
          "--env",
          "staging",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: baseCleanEnv,
        },
      );
      expect(
        dryRunMatched.status,
        dryRunMatched.stdout + dryRunMatched.stderr,
      ).toBe(0);
      expect(dryRunMatched.stdout + dryRunMatched.stderr).toContain(
        "D1 migration skipped for dry run.",
      );
      expect(readMockWranglerCalls()).toHaveLength(0);

      // 6. Matching --env staging with --allow-remote invokes mock Wrangler against staging-db without --env or CLOUDFLARE_ENV
      const matched = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--allow-remote",
          "--skip-sdk",
          "--config",
          flattenedStaging,
          "--env",
          "staging",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: baseCleanEnv,
        },
      );
      expect(matched.status, matched.stdout + matched.stderr).toBe(0);
      expect(readMockWranglerCalls()).toEqual([
        {
          args: [
            "d1",
            "migrations",
            "apply",
            "staging-db",
            "--config",
            flattenedStaging,
            "--remote",
          ],
          cloudflareEnv: null,
        },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects matching-env dist/ and flattened configs in build/publish and non-TOML overrides in prebuild with zero remote commands and intact artifacts", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-dist-guard-"),
    );
    try {
      const distServerDir = path.join(root, "dist", "server");
      const distArtifact = path.join(distServerDir, "wrangler.json");
      const distBundle = path.join(distServerDir, "index.js");
      const externalArtifactDir = path.join(root, "release", "server");
      const externalArtifact = path.join(externalArtifactDir, "wrangler.json");
      const mockWranglerLog = path.join(root, "mock-wrangler-calls.log");

      const artifactJson = `${JSON.stringify(
        {
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
          topLevelName: "insightflare",
        },
        null,
        2,
      )}\n`;
      const bundleContent =
        'export default { fetch() { return new Response("ok"); } };\n';

      for (const dir of [distServerDir, externalArtifactDir]) {
        const mockWranglerBin = path.join(
          dir,
          "node_modules",
          "wrangler",
          "bin",
          "wrangler.js",
        );
        fs.mkdirSync(path.dirname(mockWranglerBin), { recursive: true });
        fs.writeFileSync(
          mockWranglerBin,
          [
            'import fs from "node:fs";',
            `fs.appendFileSync(${JSON.stringify(mockWranglerLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
            "",
          ].join("\n"),
        );
      }
      fs.writeFileSync(distArtifact, artifactJson);
      fs.writeFileSync(distBundle, bundleContent);
      fs.writeFileSync(externalArtifact, artifactJson);

      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "CLOUDFLARE_ENV",
        "INSIGHTFLARE_ENV",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_D1_DATABASE",
        "INSIGHTFLARE_D1_DATABASE_NAME",
        "INSIGHTFLARE_STAGING_D1_DATABASE",
        "INSIGHTFLARE_STAGING_D1_DATABASE_NAME",
        "D1_DATABASE_NAME",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
        "SESSION_WINDOW_MINUTES",
        "INSIGHTFLARE_WORKER_NAME",
      ]);
      const baseCleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const readMockWranglerCalls = () =>
        fs.existsSync(mockWranglerLog)
          ? fs
              .readFileSync(mockWranglerLog, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
          : [];

      // 1. Matching named-env generated artifact inside dist/server/wrangler.json MUST be rejected by publish and build
      //    (both --config and INSIGHTFLARE_WRANGLER_CONFIG, even with --allow-remote and override env vars set).
      for (const selector of ["cli", "env"] as const) {
        const selectorEnv: NodeJS.ProcessEnv = {
          ...baseCleanEnv,
          SESSION_WINDOW_MINUTES: "45",
          ...(selector === "env"
            ? { INSIGHTFLARE_WRANGLER_CONFIG: "dist/server/wrangler.json" }
            : {}),
        };
        const configFlags =
          selector === "cli" ? ["--config", "dist/server/wrangler.json"] : [];

        // In-process publishWorker & buildWorker
        const publishCalls: string[][] = [];
        await expect(
          publishWorker(
            [
              "--target",
              "cf",
              ...configFlags,
              "--env",
              "staging",
              "--allow-remote",
            ],
            {
              ...createRuntime("publish", "Publish"),
              runCommand: async (_cmd: string, args: string[]) => {
                publishCalls.push(args);
              },
            },
            selectorEnv,
            root,
          ),
        ).rejects.toThrow(/cleaned build output directory.*pnpm run deploy/);
        expect(publishCalls).toHaveLength(0);

        const buildCalls: string[][] = [];
        await expect(
          buildWorker(
            [
              "--target",
              "cf",
              ...configFlags,
              "--env",
              "staging",
              "--allow-remote",
            ],
            {
              ...createRuntime("build", "Build"),
              runCommand: async (_cmd: string, args: string[]) => {
                buildCalls.push(args);
              },
            },
            selectorEnv,
            root,
          ),
        ).rejects.toThrow(/cleaned build output directory.*pnpm run deploy/);
        expect(buildCalls).toHaveLength(0);

        // Real spawned publish.ts and build.ts CLIs with cwd=root
        for (const [scriptName, extraArgs] of [
          ["publish.ts", ["--env", "staging", "--allow-remote"]],
          [
            "build.ts",
            ["--env", "staging", "--allow-remote", "--skip-packages"],
          ],
        ] as const) {
          const res = spawnSync(
            process.execPath,
            [
              tsxCli,
              path.join(ROOT_DIR, "scripts", scriptName),
              "--target",
              "cf",
              ...configFlags,
              ...extraArgs,
            ],
            {
              cwd: root,
              encoding: "utf8",
              env: selectorEnv,
            },
          );
          expect(res.status, `${selector}/${scriptName}`).not.toBe(0);
          expect(res.stdout + res.stderr).toContain(
            "cleaned build output directory",
          );
          expect(res.stdout + res.stderr).toContain("pnpm run deploy");
        }
      }

      // Verify zero remote commands ran and dist/ artifacts are completely intact
      expect(readMockWranglerCalls()).toHaveLength(0);
      expect(fs.readFileSync(distArtifact, "utf8")).toBe(artifactJson);
      expect(fs.readFileSync(distBundle, "utf8")).toBe(bundleContent);

      // 2. Matching named-env flattened artifact outside dist/ MUST also be rejected by publish and build
      const externalPublishRes = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "publish.ts"),
          "--target",
          "cf",
          "--config",
          externalArtifact,
          "--env",
          "staging",
          "--allow-remote",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: baseCleanEnv,
        },
      );
      expect(externalPublishRes.status).not.toBe(0);
      expect(externalPublishRes.stdout + externalPublishRes.stderr).toContain(
        "flattened generated Wrangler artifact",
      );
      expect(externalPublishRes.stdout + externalPublishRes.stderr).toContain(
        "pnpm run deploy",
      );
      expect(readMockWranglerCalls()).toHaveLength(0);
      expect(fs.readFileSync(externalArtifact, "utf8")).toBe(artifactJson);

      // 3. prebuild.ts MUST reject applying TOML env overrides to a JSON artifact without mutating it or running remote D1 migrations
      const prebuildOverrideRes = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--config",
          externalArtifact,
          "--env",
          "staging",
          "--allow-remote",
          "--skip-sdk",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...baseCleanEnv,
            INSIGHTFLARE_WORKER_NAME: "overridden-worker",
            SESSION_WINDOW_MINUTES: "45",
          },
        },
      );
      expect(prebuildOverrideRes.status).not.toBe(0);
      expect(prebuildOverrideRes.stdout + prebuildOverrideRes.stderr).toContain(
        "non-TOML config",
      );
      expect(readMockWranglerCalls()).toHaveLength(0);
      expect(fs.readFileSync(externalArtifact, "utf8")).toBe(artifactJson);
      expect(() =>
        JSON.parse(fs.readFileSync(externalArtifact, "utf8")),
      ).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("forwards --config, --database, and --public-origin in publish.ts deployArgs when explicitly supplied via CLI or env", () => {
    const cliArgv = [
      "--target",
      "cf",
      "--config",
      "custom.toml",
      "--database",
      "custom-db",
      "--public-origin",
      "https://analytics.example.org",
      "--env",
      "staging",
    ];
    const cliOptions = parseCommonOptions(cliArgv);
    const cliForwarded = deployArgs(cliOptions, cliArgv, {});
    expect(cliForwarded).toContain("--config");
    expect(cliForwarded[cliForwarded.indexOf("--config") + 1]).toBe(
      "custom.toml",
    );
    expect(cliForwarded).toContain("--database");
    expect(cliForwarded[cliForwarded.indexOf("--database") + 1]).toBe(
      "custom-db",
    );
    expect(cliForwarded).toContain("--public-origin");
    expect(cliForwarded[cliForwarded.indexOf("--public-origin") + 1]).toBe(
      "https://analytics.example.org",
    );
    expect(cliForwarded).toContain("--env");

    const equalsArgv = [
      "--target",
      "cf",
      "--public-origin=https://equals.example.org",
    ];
    const equalsOptions = parseCommonOptions(equalsArgv);
    const equalsForwarded = deployArgs(equalsOptions, equalsArgv, {});
    expect(equalsForwarded).toContain("--public-origin");
    expect(
      equalsForwarded[equalsForwarded.indexOf("--public-origin") + 1],
    ).toBe("https://equals.example.org");

    const envArgv = ["--target", "cf"];
    const envOptions = parseCommonOptions(envArgv);
    const envForwarded = deployArgs(envOptions, envArgv, {
      INSIGHTFLARE_D1_DATABASE: "env-db",
      INSIGHTFLARE_WRANGLER_CONFIG: "env.toml",
    });
    expect(envForwarded).toContain("--config");
    expect(envForwarded[envForwarded.indexOf("--config") + 1]).toBe("env.toml");
    expect(envForwarded).toContain("--database");
    expect(envForwarded[envForwarded.indexOf("--database") + 1]).toBe("env-db");
    expect(envForwarded).not.toContain("--public-origin");
  });
});

describe("db.ts and ops.ts D1 resolution, safeguards, and interactive stdio", () => {
  it("resolves configured D1 targets and explicit overrides in db.ts", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "custom-db-name",
      envBlock: { databaseName: "staging-db-name", name: "staging" },
    });
    try {
      const migrateOpts = parseDbOptions([
        "--target",
        "local",
        "--action",
        "migrate",
        "--config",
        fixture.configPath,
      ]);
      expect(resolveDbTarget(migrateOpts, {})).toBe("custom-db-name");
      expect(
        resolveDbTarget(migrateOpts, {
          INSIGHTFLARE_D1_DATABASE: "env-override-db",
        }),
      ).toBe("env-override-db");
      expect(dbWranglerArgs(migrateOpts, "custom-db-name")).toEqual([
        "d1",
        "migrations",
        "apply",
        "custom-db-name",
        "--config",
        fixture.configPath,
        "--local",
      ]);

      const envAuditOpts = parseDbOptions([
        "--target",
        "cf",
        "--action",
        "audit:events",
        "--config",
        fixture.configPath,
        "--env",
        "staging",
      ]);
      expect(resolveDbTarget(envAuditOpts)).toBe("staging-db-name");
      expect(dbWranglerArgs(envAuditOpts).slice(0, 6)).toEqual([
        "d1",
        "execute",
        "staging-db-name",
        "--config",
        fixture.configPath,
        "--remote",
      ]);

      const explicitCreate = parseDbOptions([
        "--target",
        "cf",
        "--action",
        "create",
        "--config",
        path.join(fixture.dir, "missing.toml"),
      ]);
      expect(
        resolveDbTarget(explicitCreate, {
          INSIGHTFLARE_D1_DATABASE_NAME: "created-from-env",
        }),
      ).toBe("created-from-env");
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("requires --allow-remote for mutating local remote db commands while allowing read-only queries with explicit --target cf", () => {
    for (const marker of [
      "CF_PAGES",
      "CF_BUILD_ID",
      "CF_BUILD_TOKEN",
      "CLOUDFLARE_BUILD_ID",
      "CLOUDFLARE_BUILD_TOKEN",
      "WORKERS_CI",
    ]) {
      vi.stubEnv(marker, undefined);
    }

    const runtime = createRuntime("db", "Database");
    const explicitMutateWithoutOptIn = [
      "--target",
      "cf",
      "--action",
      "migrate",
    ];
    expect(() =>
      assertDbEnvironment(
        parseDbOptions(explicitMutateWithoutOptIn),
        explicitMutateWithoutOptIn,
        runtime,
      ),
    ).toThrow(/--allow-remote/);

    const explicitMutateWithOptIn = [
      "--target",
      "cf",
      "--action",
      "migrate",
      "--allow-remote",
    ];
    expect(() =>
      assertDbEnvironment(
        parseDbOptions(explicitMutateWithOptIn),
        explicitMutateWithOptIn,
        runtime,
      ),
    ).not.toThrow();

    const readOnlyExplicit = ["--target", "cf", "--action", "audit:events"];
    expect(() =>
      assertDbEnvironment(
        parseDbOptions(readOnlyExplicit),
        readOnlyExplicit,
        runtime,
      ),
    ).not.toThrow();

    const implicitArgv = ["--action", "migrate"];
    expect(() =>
      assertDbEnvironment(parseDbOptions(implicitArgv), implicitArgv, runtime),
    ).toThrow(/explicit --target cf/);
  });

  it("resolves ops.ts d1:create target, interactive stdio, and read-only vs mutating remote opt-in", () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "ops-configured-db",
    });
    try {
      const createOpts = parseOpsOptions([
        "--target",
        "cf",
        "--action",
        "d1:create",
        "--config",
        fixture.configPath,
      ]);
      expect(opsWranglerArgs(createOpts, {})).toEqual([
        "d1",
        "create",
        "ops-configured-db",
        "--config",
        fixture.configPath,
      ]);

      expect(isInteractiveAction("secret")).toBe(true);
      expect(isInteractiveAction("tail")).toBe(true);
      expect(isInteractiveAction("d1:create")).toBe(false);
      expect(isReadOnlyAction("tail")).toBe(true);
      expect(isReadOnlyAction("secret")).toBe(false);
      expect(isReadOnlyAction("d1:create")).toBe(false);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("rejects --dry-run and --dry-run=* in ops.ts without logging a dry-run header or spawning Wrangler", async () => {
    const actions: Array<string[]> = [
      ["--target", "cf", "--action", "d1:create"],
      ["--target", "cf", "--action", "secret", "--name", "MAIN_SECRET"],
      ["--target", "cf", "--action", "tail"],
    ];
    const dryRunFlags = ["--dry-run", "--dry-run=true", "--dry-run=false"];

    for (const actionArgs of actions) {
      for (const flag of dryRunFlags) {
        expect(() => parseOpsOptions([...actionArgs, flag])).toThrow(
          /Operations commands do not support dry-run/,
        );
      }
    }

    const baseRuntime = createRuntime("ops", "Operations");
    const runCommand = vi.fn<typeof baseRuntime.runCommand>(async () => {});
    const runtime = {
      ...baseRuntime,
      runCommand,
    };

    const validOptions = parseOpsOptions([
      "--target",
      "cf",
      "--action",
      "d1:create",
    ]);
    await expect(
      runOpsAction(runtime, { ...validOptions, dryRun: true }),
    ).rejects.toThrow(/Operations commands do not support dry-run/);
    expect(runCommand).not.toHaveBeenCalled();

    const tsxCli = path.join(
      ROOT_DIR,
      "node_modules",
      "tsx",
      "dist",
      "cli.mjs",
    );
    const cliResult = spawnSync(
      process.execPath,
      [
        tsxCli,
        path.join(ROOT_DIR, "scripts", "ops.ts"),
        "--target",
        "cf",
        "--action",
        "d1:create",
        "--dry-run",
      ],
      {
        cwd: ROOT_DIR,
        encoding: "utf8",
      },
    );
    const output = cliResult.stdout + cliResult.stderr;
    expect(cliResult.status).toBe(1);
    expect(output).toContain("Operations commands do not support dry-run");
    expect(output).not.toContain("Dry run: enabled");
  });

  it("rejects --dry-run and valued boolean flags (separated and equals) in db.ts and ops.ts without logging headers or spawning Wrangler", async () => {
    const actions: Array<string[]> = [
      ["--target", "cf", "--action", "migrate"],
      ["--target", "cf", "--action", "create"],
      ["--target", "cf", "--action", "audit:events"],
      ["--target", "cf", "--action", "events:repair"],
    ];
    const dryRunArgsList: Array<string[]> = [
      ["--dry-run"],
      ["--dry-run=true"],
      ["--dry-run=false"],
      ["--dry-run="],
      ["--dry-run", "true"],
      ["--dry-run", "false"],
    ];

    for (const actionArgs of actions) {
      for (const flagArgs of dryRunArgsList) {
        expect(() => parseDbOptions([...actionArgs, ...flagArgs])).toThrow(
          /Database commands do not support dry-run/,
        );
      }
    }

    for (const remoteArgs of [
      ["--allow-remote=true"],
      ["--allow-remote=false"],
      ["--allow-remote="],
      ["--allow-remote", "true"],
      ["--allow-remote", "false"],
    ]) {
      expect(() => parseDbOptions(["--target", "cf", ...remoteArgs])).toThrow(
        "Use --allow-remote without a value",
      );
      expect(() =>
        parseDbOptions([
          "--target",
          "cf",
          "--action",
          "migrate",
          ...remoteArgs,
        ]),
      ).toThrow("Use --allow-remote without a value");
      expect(() =>
        parseOpsOptions(["--target", "cf", "--action", "tail", ...remoteArgs]),
      ).toThrow("Use --allow-remote without a value");
    }

    expect(
      parseDbOptions([
        "--allow-remote",
        "--target",
        "cf",
        "--action",
        "migrate",
        "--database",
        "custom-db",
      ]),
    ).toMatchObject({
      action: "migrate",
      allowRemote: true,
      database: "custom-db",
      target: "cf",
    });
    expect(
      parseDbOptions([
        "--target",
        "cf",
        "--action",
        "migrate",
        "--allow-remote",
      ]).allowRemote,
    ).toBe(true);
    expect(
      parseOpsOptions(["--allow-remote", "--target", "cf", "--action", "tail"])
        .allowRemote,
    ).toBe(true);

    const baseRuntime = createRuntime("db", "Database");
    const runCommand = vi.fn<typeof baseRuntime.runCommand>(async () => {});
    const runtime = {
      ...baseRuntime,
      runCommand,
    };

    const validOptions = parseDbOptions([
      "--target",
      "cf",
      "--action",
      "migrate",
    ]);
    await expect(
      runDbAction(runtime, { ...validOptions, dryRun: true }, "DB", []),
    ).rejects.toThrow(/Database commands do not support dry-run/);
    await expect(
      runDbAction(runtime, validOptions, "DB", ["--dry-run=true"]),
    ).rejects.toThrow(/Database commands do not support dry-run/);
    expect(runCommand).not.toHaveBeenCalled();

    const tsxCli = path.join(
      ROOT_DIR,
      "node_modules",
      "tsx",
      "dist",
      "cli.mjs",
    );
    for (const [extraArgs, expectedError] of [
      [["--dry-run"], "Database commands do not support dry-run"],
      [["--dry-run=true"], "Database commands do not support dry-run"],
      [["--dry-run="], "Database commands do not support dry-run"],
      [["--dry-run", "false"], "Database commands do not support dry-run"],
      [["--allow-remote=false"], "Use --allow-remote without a value"],
      [["--allow-remote", "false"], "Use --allow-remote without a value"],
    ] as const) {
      const cliResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "db.ts"),
          "--target",
          "cf",
          "--action",
          "migrate",
          ...extraArgs,
        ],
        {
          cwd: ROOT_DIR,
          encoding: "utf8",
        },
      );
      const output = cliResult.stdout + cliResult.stderr;
      expect(cliResult.status).toBe(1);
      expect(output).toContain(expectedError);
      expect(output).not.toContain("Dry run: enabled");
      expect(output).not.toContain("Action: migrate");
    }
  }, 30_000);

  it("fails closed on valued boolean flags (separated and equals) in deploy.ts, publish.ts, build.ts, and prebuild.ts before running child commands", async () => {
    const deployBase = createRuntime("deploy", "Deploy");
    const deployRun = vi.fn<typeof deployBase.runCommand>(async () => {});
    const deployRuntime = { ...deployBase, runCommand: deployRun };

    const publishBase = createRuntime("publish", "Publish");
    const publishRun = vi.fn<typeof publishBase.runCommand>(async () => {});
    const publishRuntime = { ...publishBase, runCommand: publishRun };

    const buildBase = createRuntime("build", "Build");
    const buildRun = vi.fn<typeof buildBase.runCommand>(async () => {});
    const buildRuntime = { ...buildBase, runCommand: buildRun };

    for (const [flag, extraArgs] of [
      ["dry-run", ["--dry-run=true"]],
      ["dry-run", ["--dry-run=false"]],
      ["dry-run", ["--dry-run="]],
      ["dry-run", ["--dry-run", "true"]],
      ["dry-run", ["--dry-run", "false"]],
      ["allow-remote", ["--allow-remote=true"]],
      ["allow-remote", ["--allow-remote=false"]],
      ["allow-remote", ["--allow-remote", "true"]],
      ["allow-remote", ["--allow-remote", "false"]],
    ] as const) {
      await expect(
        deployWorker(["--target", "cf", ...extraArgs], deployRuntime),
      ).rejects.toThrow(`Use --${flag} without a value`);
      await expect(
        publishWorker(["--target", "cf", ...extraArgs], publishRuntime, {}),
      ).rejects.toThrow(`Use --${flag} without a value`);
      await expect(
        buildWorker(["--target", "cf", ...extraArgs], buildRuntime, {}),
      ).rejects.toThrow(`Use --${flag} without a value`);
    }
    for (const skipArgs of [
      ["--skip-packages=false"],
      ["--skip-packages", "false"],
    ]) {
      await expect(
        buildWorker(["--target", "cf", ...skipArgs], buildRuntime, {}),
      ).rejects.toThrow("Use --skip-packages without a value");
    }
    expect(deployRun).not.toHaveBeenCalled();
    expect(publishRun).not.toHaveBeenCalled();
    expect(buildRun).not.toHaveBeenCalled();

    const tsxCli = path.join(
      ROOT_DIR,
      "node_modules",
      "tsx",
      "dist",
      "cli.mjs",
    );
    for (const scriptName of ["publish.ts", "build.ts", "prebuild.ts"]) {
      for (const [extraArgs, expectedError] of [
        [["--dry-run=true"], "Use --dry-run without a value"],
        [["--dry-run", "false"], "Use --dry-run without a value"],
        [["--allow-remote", "false"], "Use --allow-remote without a value"],
      ] as const) {
        const cliResult = spawnSync(
          process.execPath,
          [
            tsxCli,
            path.join(ROOT_DIR, "scripts", scriptName),
            "--target",
            "cf",
            ...extraArgs,
          ],
          {
            cwd: ROOT_DIR,
            encoding: "utf8",
          },
        );
        const output = cliResult.stdout + cliResult.stderr;
        expect(cliResult.status).toBe(1);
        expect(output).toContain(expectedError);
        expect(output).not.toContain("Dry run:");
      }
    }
  }, 60_000);
});

describe("check-env.ts secret validation and package.json deploy metadata", () => {
  it("enforces unified 32-char and 3.5-bit entropy rules for MAIN_SECRET and DAILY_SALT_SECRET", async () => {
    expect(validateSecret(STRONG_SECRET)).toBeNull();
    expect(validateSecret(SHORT_SECRET)).toMatch(/32 characters/);
    expect(validateSecret(LOW_ENTROPY_SECRET)).toMatch(/Entropy is too low/);

    expect(hasUsableSecretSource({ MAIN_SECRET: STRONG_SECRET })).toBe(true);
    expect(hasUsableSecretSource({ DAILY_SALT_SECRET: STRONG_SECRET })).toBe(
      true,
    );
    expect(hasUsableSecretSource({ DAILY_SALT_SECRET: SHORT_SECRET })).toBe(
      false,
    );
    expect(hasUsableSecretSource({ MAIN_SECRET: LOW_ENTROPY_SECRET })).toBe(
      false,
    );

    vi.stubEnv("DEMO_MODE", undefined);
    vi.stubEnv("MAIN_SECRET", undefined);
    vi.stubEnv("DAILY_SALT_SECRET", SHORT_SECRET);
    await expect(
      checkEnvironmentVariables({
        runtimeSecretsAvailable: true,
        strict: true,
      }),
    ).rejects.toThrow(/missing or invalid/);

    vi.stubEnv("DAILY_SALT_SECRET", STRONG_SECRET);
    await expect(
      checkEnvironmentVariables({
        runtimeSecretsAvailable: true,
        strict: true,
      }),
    ).resolves.toBeUndefined();
  });

  it("allows missing build-time secrets on Cloudflare targets while rejecting weak build-time secrets", async () => {
    vi.stubEnv("DEMO_MODE", undefined);
    vi.stubEnv("MAIN_SECRET", undefined);
    vi.stubEnv("DAILY_SALT_SECRET", undefined);

    await expect(
      checkEnvironmentVariables({
        runtimeSecretsAvailable: false,
        strict: true,
      }),
    ).resolves.toBeUndefined();

    vi.stubEnv("MAIN_SECRET", SHORT_SECRET);
    await expect(
      checkEnvironmentVariables({
        runtimeSecretsAvailable: false,
        strict: true,
      }),
    ).rejects.toThrow(/missing or invalid/);

    vi.stubEnv("MAIN_SECRET", undefined);
    vi.stubEnv("DAILY_SALT_SECRET", LOW_ENTROPY_SECRET);
    await expect(
      checkEnvironmentVariables({
        runtimeSecretsAvailable: false,
        strict: true,
      }),
    ).rejects.toThrow(/missing or invalid/);
  });

  it("matches pinned Wrangler local runtime bindings when .dev.vars.<env> is missing, empty, or present and respects process.env rules", async () => {
    const fixture = createIsolatedWranglerFixture({
      databaseName: "insightflare",
      envBlock: { databaseName: "staging-local-db", name: "staging" },
    });
    const toNonEmptyStringBindings = (
      bindings: unknown,
    ): Record<string, string> => {
      const result: Record<string, string> = {};
      if (!bindings || typeof bindings !== "object") {
        return result;
      }
      for (const [key, value] of Object.entries(bindings)) {
        if (typeof value === "string" && value.length > 0) {
          result[key] = value;
        }
      }
      return result;
    };

    try {
      const stagingSecret = "Z8x#4vB2nM!9qW6eR1tY5uI0oP3aS7dF";
      vi.stubEnv("DEMO_MODE", undefined);
      vi.stubEnv("MAIN_SECRET", undefined);
      vi.stubEnv("DAILY_SALT_SECRET", undefined);
      vi.stubEnv("BOOTSTRAP_ADMIN_PASSWORD", undefined);
      vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", undefined);
      vi.stubEnv("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV", undefined);

      // 1. Named .dev.vars.staging is MISSING, base .dev.vars has MAIN_SECRET:
      // Wrangler falls back to .dev.vars for staging (note: quotes are required
      // when a value contains '#' because Wrangler's dotenv parser treats unquoted '#' as comment).
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET="${STRONG_SECRET}"\n`,
      );
      const mfMissingNamed = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, "staging")
          .workerOptions.bindings,
      );
      expect(mfMissingNamed).toEqual({ MAIN_SECRET: STRONG_SECRET });
      expect(
        loadDevVars({ configPath: fixture.configPath, envName: "staging" }),
      ).toEqual(mfMissingNamed);
      expect(
        resolveCheckEnv({
          configPath: fixture.configPath,
          envName: "staging",
        }),
      ).toEqual(mfMissingNamed);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();
      // process.env is never mutated.
      expect(process.env.MAIN_SECRET).toBeUndefined();

      // Unquoted '#' is truncated by Wrangler's dotenv parser, so precheck rejects it too.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET=${STRONG_SECRET}\n`,
      );
      const mfUnquotedHash = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, "staging")
          .workerOptions.bindings,
      );
      expect(mfUnquotedHash).toEqual({ MAIN_SECRET: "a9F" });
      expect(
        resolveCheckEnv({
          configPath: fixture.configPath,
          envName: "staging",
        }),
      ).toEqual(mfUnquotedHash);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // Restore valid quoted secret in base .dev.vars for subsequent staging tests.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET="${STRONG_SECRET}"\n`,
      );

      // 2. Named .dev.vars.staging is PRESENT with only TEST_FLAG=1 while base .dev.vars
      // AND process.env both have MAIN_SECRET:
      // Wrangler selects .dev.vars.staging exclusively (no merge from .dev.vars or process.env).
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars.staging"),
        "TEST_FLAG=1\n",
      );
      const mfPresentNamed = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, "staging")
          .workerOptions.bindings,
      );
      expect(mfPresentNamed).toEqual({ TEST_FLAG: "1" });
      expect(
        loadDevVars({ configPath: fixture.configPath, envName: "staging" }),
      ).toEqual(mfPresentNamed);
      expect(
        resolveCheckEnv({
          configPath: fixture.configPath,
          envName: "staging",
        }),
      ).toEqual(mfPresentNamed);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 3. Named .dev.vars.staging is EMPTY while base .dev.vars AND process.env have MAIN_SECRET:
      // Wrangler still selects .dev.vars.staging exclusively (empty bindings, no fallback).
      fs.writeFileSync(path.join(fixture.dir, ".dev.vars.staging"), "");
      const mfEmptyNamed = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, "staging")
          .workerOptions.bindings,
      );
      expect(mfEmptyNamed).toEqual({});
      expect(
        loadDevVars({ configPath: fixture.configPath, envName: "staging" }),
      ).toEqual(mfEmptyNamed);
      expect(
        resolveCheckEnv({
          configPath: fixture.configPath,
          envName: "staging",
        }),
      ).toEqual(mfEmptyNamed);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 4. Named .dev.vars.staging is PRESENT with valid MAIN_SECRET:
      // Wrangler selects .dev.vars.staging and precheck passes.
      vi.stubEnv("MAIN_SECRET", undefined);
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars.staging"),
        `MAIN_SECRET="${stagingSecret}"\n`,
      );
      const mfValidNamed = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, "staging")
          .workerOptions.bindings,
      );
      expect(mfValidNamed).toEqual({ MAIN_SECRET: stagingSecret });
      expect(
        resolveCheckEnv({
          configPath: fixture.configPath,
          envName: "staging",
        }),
      ).toEqual(mfValidNamed);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();
      expect(process.env.MAIN_SECRET).toBeUndefined();

      // 5. Base .dev.vars selected (default env) with empty/weak secret does NOT pull
      // missing or overriding secrets from process.env.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        "MAIN_SECRET=\nTEST_FLAG=base\n",
      );
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const mfBaseSelected = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, undefined)
          .workerOptions.bindings,
      );
      expect(mfBaseSelected).toEqual({ TEST_FLAG: "base" });
      expect(resolveCheckEnv({ configPath: fixture.configPath })).toEqual(
        mfBaseSelected,
      );
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 6. When NO .dev.vars* files exist:
      // - CLOUDFLARE_INCLUDE_PROCESS_ENV=true matches real Wrangler runtime bindings.
      // - Without CLOUDFLARE_INCLUDE_PROCESS_ENV, resolveCheckEnv preserves shell process.env
      //   fallback for local prebuild callers without .dev.vars files.
      fs.rmSync(path.join(fixture.dir, ".dev.vars"));
      fs.rmSync(path.join(fixture.dir, ".dev.vars.staging"));
      vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", "true");
      const mfProcessEnv = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(fixture.configPath, undefined)
          .workerOptions.bindings,
      );
      expect(mfProcessEnv.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(loadDevVars({ configPath: fixture.configPath }).MAIN_SECRET).toBe(
        STRONG_SECRET,
      );

      vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", undefined);
      expect(
        resolveCheckEnv({ configPath: fixture.configPath }).MAIN_SECRET,
      ).toBe(STRONG_SECRET);
      await expect(
        checkEnvironmentVariables({
          configPath: fixture.configPath,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // 7. Omitting configPath/devVarsDir (as cf target does) ignores .dev.vars completely.
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET=${SHORT_SECRET}\n`,
      );
      vi.stubEnv("MAIN_SECRET", undefined);
      await expect(
        checkEnvironmentVariables({
          runtimeSecretsAvailable: false,
          strict: true,
        }),
      ).resolves.toBeUndefined();
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("never lets no-file shell fallback override explicit Wrangler bindings (valid, weak, empty) or [secrets], while preserving missing-binding fallback and named-only positive control", async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-wrangler-binding-precedence-"),
    );
    const toNonEmptyStringBindings = (
      bindings: unknown,
    ): Record<string, string> => {
      const result: Record<string, string> = {};
      if (!bindings || typeof bindings !== "object") {
        return result;
      }
      for (const [key, value] of Object.entries(bindings)) {
        if (typeof value === "string" && value.length > 0) {
          result[key] = value;
        }
      }
      return result;
    };

    try {
      const stagingSecret = "Z8x#4vB2nM!9qW6eR1tY5uI0oP3aS7dF";
      vi.stubEnv("DEMO_MODE", undefined);
      vi.stubEnv("MAIN_SECRET", undefined);
      vi.stubEnv("DAILY_SALT_SECRET", undefined);
      vi.stubEnv("BOOTSTRAP_ADMIN_PASSWORD", undefined);
      vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", "false");
      vi.stubEnv("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV", undefined);

      const writeToml = (filename: string, extraLines: string[]): string => {
        const configPath = path.join(dir, filename);
        fs.writeFileSync(
          configPath,
          [
            'name = "insightflare-precedence-fixture"',
            'compatibility_date = "2026-03-01"',
            ...extraLines,
            "",
          ].join("\n"),
        );
        return configPath;
      };

      // 1. Contradictory binding A: configured valid MAIN_SECRET + shell weak MAIN_SECRET
      // No .dev.vars/.env and shell import disabled -> runtime is valid, precheck must pass.
      const validConfiguredConfig = writeToml("wrangler.valid-var.toml", [
        "[vars]",
        `MAIN_SECRET = ${JSON.stringify(STRONG_SECRET)}`,
      ]);
      vi.stubEnv("MAIN_SECRET", SHORT_SECRET);
      const mfValidConfigured = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(validConfiguredConfig, undefined)
          .workerOptions.bindings,
      );
      expect(mfValidConfigured.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(hasUsableSecretSource(mfValidConfigured)).toBe(true);
      const resolvedValidConfigured = resolveCheckEnv({
        configPath: validConfiguredConfig,
      });
      expect(resolvedValidConfigured.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(hasUsableSecretSource(resolvedValidConfigured)).toBe(true);
      await expect(
        checkEnvironmentVariables({
          configPath: validConfiguredConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // 2. Contradictory binding B: configured weak MAIN_SECRET + shell strong MAIN_SECRET
      // No .dev.vars/.env and shell import disabled -> runtime is invalid, precheck must reject.
      const weakConfiguredConfig = writeToml("wrangler.weak-var.toml", [
        "[vars]",
        `MAIN_SECRET = ${JSON.stringify(SHORT_SECRET)}`,
      ]);
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const mfWeakConfigured = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(weakConfiguredConfig, undefined)
          .workerOptions.bindings,
      );
      expect(mfWeakConfigured.MAIN_SECRET).toBe(SHORT_SECRET);
      expect(hasUsableSecretSource(mfWeakConfigured)).toBe(false);
      const resolvedWeakConfigured = resolveCheckEnv({
        configPath: weakConfiguredConfig,
      });
      expect(resolvedWeakConfigured.MAIN_SECRET).toBe(SHORT_SECRET);
      expect(hasUsableSecretSource(resolvedWeakConfigured)).toBe(false);
      await expect(
        checkEnvironmentVariables({
          configPath: weakConfiguredConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 3. Explicitly configured empty MAIN_SECRET = "" + shell strong MAIN_SECRET
      // Empty configured binding must NOT be replaced by shell fallback.
      const emptyConfiguredConfig = writeToml("wrangler.empty-var.toml", [
        "[vars]",
        'MAIN_SECRET = ""',
      ]);
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const mfEmptyConfigured = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(emptyConfiguredConfig, undefined)
          .workerOptions.bindings,
      );
      expect(mfEmptyConfigured.MAIN_SECRET).toBeUndefined();
      expect(hasUsableSecretSource(mfEmptyConfigured)).toBe(false);
      const resolvedEmptyConfigured = resolveCheckEnv({
        configPath: emptyConfiguredConfig,
      });
      expect(resolvedEmptyConfigured.MAIN_SECRET).toBeUndefined();
      expect(hasUsableSecretSource(resolvedEmptyConfigured)).toBe(false);
      await expect(
        checkEnvironmentVariables({
          configPath: emptyConfiguredConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 4. Selected [secrets]: honors Wrangler's required secrets allowlist without leaking
      // unselected shell secrets.
      const unselectedSecretsConfig = writeToml(
        "wrangler.secrets-unselected.toml",
        ["[secrets]", 'required = ["OTHER_SECRET"]'],
      );
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const mfUnselectedSecrets = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(unselectedSecretsConfig, undefined)
          .workerOptions.bindings,
      );
      expect(mfUnselectedSecrets.MAIN_SECRET).toBeUndefined();
      expect(hasUsableSecretSource(mfUnselectedSecrets)).toBe(false);
      const resolvedUnselectedSecrets = resolveCheckEnv({
        configPath: unselectedSecretsConfig,
      });
      expect(resolvedUnselectedSecrets.MAIN_SECRET).toBeUndefined();
      expect(hasUsableSecretSource(resolvedUnselectedSecrets)).toBe(false);
      await expect(
        checkEnvironmentVariables({
          configPath: unselectedSecretsConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      const selectedSecretsConfig = writeToml(
        "wrangler.secrets-selected.toml",
        ["[secrets]", 'required = ["MAIN_SECRET"]'],
      );
      const mfSelectedSecrets = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(selectedSecretsConfig, undefined)
          .workerOptions.bindings,
      );
      expect(mfSelectedSecrets.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(hasUsableSecretSource(mfSelectedSecrets)).toBe(true);
      const resolvedSelectedSecrets = resolveCheckEnv({
        configPath: selectedSecretsConfig,
      });
      expect(resolvedSelectedSecrets.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(hasUsableSecretSource(resolvedSelectedSecrets)).toBe(true);
      await expect(
        checkEnvironmentVariables({
          configPath: selectedSecretsConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // 5. Legacy shell-only fallback is preserved ONLY for missing bindings when no
      // .dev.vars/.env or [secrets] config exists.
      const missingBindingConfig = writeToml("wrangler.missing-var.toml", []);
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const resolvedMissingBinding = resolveCheckEnv({
        configPath: missingBindingConfig,
      });
      expect(resolvedMissingBinding.MAIN_SECRET).toBe(STRONG_SECRET);
      expect(hasUsableSecretSource(resolvedMissingBinding)).toBe(true);
      await expect(
        checkEnvironmentVariables({
          configPath: missingBindingConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // 6. Named-only positive control: only .dev.vars.staging exists (no base .dev.vars,
      // no shell MAIN_SECRET) and supplies valid MAIN_SECRET for --env staging.
      const namedOnlyDir = path.join(dir, "named-only");
      fs.mkdirSync(namedOnlyDir, { recursive: true });
      const namedOnlyConfig = path.join(namedOnlyDir, "wrangler.toml");
      fs.writeFileSync(
        namedOnlyConfig,
        [
          'name = "insightflare-named-only"',
          'compatibility_date = "2026-03-01"',
          "[env.staging]",
          'name = "insightflare-named-only-staging"',
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(namedOnlyDir, ".dev.vars.staging"),
        `MAIN_SECRET="${stagingSecret}"\n`,
      );
      vi.stubEnv("MAIN_SECRET", undefined);
      const mfNamedOnly = toNonEmptyStringBindings(
        unstable_getMiniflareWorkerOptions(namedOnlyConfig, "staging")
          .workerOptions.bindings,
      );
      expect(mfNamedOnly).toEqual({ MAIN_SECRET: stagingSecret });
      expect(hasUsableSecretSource(mfNamedOnly)).toBe(true);
      const resolvedNamedOnly = resolveCheckEnv({
        configPath: namedOnlyConfig,
        envName: "staging",
      });
      expect(resolvedNamedOnly).toEqual(mfNamedOnly);
      expect(hasUsableSecretSource(resolvedNamedOnly)).toBe(true);
      await expect(
        checkEnvironmentVariables({
          configPath: namedOnlyConfig,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-text root secret bindings (e.g. JSON number MAIN_SECRET) instead of treating them as absent", async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-nontext-secret-"),
    );
    try {
      vi.stubEnv("DEMO_MODE", undefined);
      vi.stubEnv("MAIN_SECRET", undefined);
      vi.stubEnv("DAILY_SALT_SECRET", undefined);
      vi.stubEnv("BOOTSTRAP_ADMIN_PASSWORD", undefined);
      vi.stubEnv("CLOUDFLARE_INCLUDE_PROCESS_ENV", "false");

      // 1. [vars] MAIN_SECRET = 12345 (number/JSON) + valid text DAILY_SALT_SECRET
      // At runtime rootSecret() stringifies MAIN_SECRET ("12345", length 5) over DAILY_SALT_SECRET.
      const numericMainConfig = path.join(dir, "wrangler.numeric-main.toml");
      fs.writeFileSync(
        numericMainConfig,
        [
          'name = "insightflare-numeric-main"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          "MAIN_SECRET = 12345",
          `DAILY_SALT_SECRET = ${JSON.stringify(STRONG_SECRET)}`,
          "",
        ].join("\n"),
      );

      const mfNumericMain = unstable_getMiniflareWorkerOptions(
        numericMainConfig,
        undefined,
      ).workerOptions.bindings as Record<string, unknown>;
      expect(mfNumericMain.MAIN_SECRET).toBe(12345);
      expect(mfNumericMain.DAILY_SALT_SECRET).toBe(STRONG_SECRET);

      await expect(
        checkEnvironmentVariables({
          configPath: numericMainConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // 2. Valid text MAIN_SECRET + non-text DAILY_SALT_SECRET = 12345 must also be rejected.
      const numericSaltConfig = path.join(dir, "wrangler.numeric-salt.toml");
      fs.writeFileSync(
        numericSaltConfig,
        [
          'name = "insightflare-numeric-salt"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          `MAIN_SECRET = ${JSON.stringify(STRONG_SECRET)}`,
          "DAILY_SALT_SECRET = 12345",
          "",
        ].join("\n"),
      );
      await expect(
        checkEnvironmentVariables({
          configPath: numericSaltConfig,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prechecks effective overridden Wrangler config in prebuild while preserving original-dir .dev.vars lookup and dry-run semantics", () => {
    const fixture = createIsolatedWranglerFixture();
    try {
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
        "INSIGHTFLARE_VAR_MAIN_SECRET",
        "INSIGHTFLARE_VAR_SESSION_WINDOW_MINUTES",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );

      // 1. Weak configured MAIN_SECRET + strong matching shell MAIN_SECRET & INSIGHTFLARE_VAR_MAIN_SECRET
      // Prebuild resolves the effective override before Stage 1 validation, passes, writes override,
      // skips D1 migrations on --dry-run, and real Wrangler runtime bindings match STRONG_SECRET.
      const baseContent = fs.readFileSync(fixture.configPath, "utf8");
      fs.writeFileSync(
        fixture.configPath,
        `${baseContent}\n[vars]\nMAIN_SECRET = ${JSON.stringify(SHORT_SECRET)}\n`,
      );

      const overridePass = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_MAIN_SECRET: STRONG_SECRET,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      const overridePassOutput = overridePass.stdout + overridePass.stderr;
      expect(overridePass.status, overridePassOutput).toBe(0);
      expect(overridePassOutput).toContain("D1 migration skipped for dry run.");
      expect(overridePassOutput).not.toContain(STRONG_SECRET);
      expect(fs.existsSync(path.join(fixture.dir, ".wrangler"))).toBe(false);

      const mfAfterOverride = unstable_getMiniflareWorkerOptions(
        fixture.configPath,
        undefined,
      ).workerOptions.bindings as Record<string, unknown>;
      expect(mfAfterOverride.MAIN_SECRET).toBe(STRONG_SECRET);

      // 2. Weak override rejects in Stage 1 without mutating the source config file.
      const beforeWeakOverride = fs.readFileSync(fixture.configPath, "utf8");
      const overrideReject = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_MAIN_SECRET: SHORT_SECRET,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      expect(overrideReject.status).not.toBe(0);
      expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(
        beforeWeakOverride,
      );

      // 3. Unrelated override preserves .dev.vars lookup relative to the original config directory.
      fs.writeFileSync(
        fixture.configPath,
        `${baseContent}\n[vars]\nMAIN_SECRET = ${JSON.stringify(SHORT_SECRET)}\n`,
      );
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars"),
        `MAIN_SECRET="${STRONG_SECRET}"\n`,
      );
      const unrelatedOverridePass = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_SESSION_WINDOW_MINUTES: "45",
          },
        },
      );
      const unrelatedOutput =
        unrelatedOverridePass.stdout + unrelatedOverridePass.stderr;
      expect(unrelatedOverridePass.status, unrelatedOutput).toBe(0);
      expect(unrelatedOutput).not.toContain(STRONG_SECRET);
      expect(fs.readFileSync(fixture.configPath, "utf8")).toContain(
        'SESSION_WINDOW_MINUTES = "45"',
      );
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves config-relative Dockerfile resolution during local prebuild overrides and cleans up temp configs on success and failure", () => {
    const fixture = createIsolatedWranglerFixture();
    try {
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
        "INSIGHTFLARE_VAR_MAIN_SECRET",
        "INSIGHTFLARE_VAR_SESSION_WINDOW_MINUTES",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const listPrecheckTempFiles = () =>
        fs
          .readdirSync(fixture.dir)
          .filter((name) => name.startsWith(".insightflare-precheck-"));

      const dockerfilePath = path.join(fixture.dir, "Dockerfile");
      fs.writeFileSync(dockerfilePath, "FROM scratch\n");

      const baseContent = fs.readFileSync(fixture.configPath, "utf8");
      const containerSection = [
        "",
        "[[containers]]",
        'class_name = "TaskRunner"',
        'image = "./Dockerfile"',
        "max_instances = 1",
        "",
      ].join("\n");

      // 1. No-override control: valid config with local ./Dockerfile passes cleanly
      const noOverrideContent = `${baseContent}${containerSection}[vars]\nMAIN_SECRET = ${JSON.stringify(STRONG_SECRET)}\n`;
      fs.writeFileSync(fixture.configPath, noOverrideContent);

      const noOverrideResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
          },
        },
      );
      const noOverrideOutput =
        noOverrideResult.stdout + noOverrideResult.stderr;
      expect(noOverrideResult.status, noOverrideOutput).toBe(0);
      expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(
        noOverrideContent,
      );
      expect(listPrecheckTempFiles()).toEqual([]);

      // 2. Override success control: weak configured MAIN_SECRET + strong override + local ./Dockerfile
      // Must pass Stage 1 using sibling temp config, apply override, match pinned Wrangler runtime bindings, and clean up temp file.
      const weakConfiguredContent = `${baseContent}${containerSection}[vars]\nMAIN_SECRET = ${JSON.stringify(SHORT_SECRET)}\n`;
      fs.writeFileSync(fixture.configPath, weakConfiguredContent);

      const overrideSuccessResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_MAIN_SECRET: STRONG_SECRET,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      const overrideSuccessOutput =
        overrideSuccessResult.stdout + overrideSuccessResult.stderr;
      expect(overrideSuccessResult.status, overrideSuccessOutput).toBe(0);
      expect(overrideSuccessOutput).not.toContain(STRONG_SECRET);
      expect(listPrecheckTempFiles()).toEqual([]);

      const mfBindings = unstable_getMiniflareWorkerOptions(
        fixture.configPath,
        undefined,
        { containerBuildId: "test-container-build" },
      ).workerOptions.bindings as Record<string, unknown>;
      expect(mfBindings.MAIN_SECRET).toBe(STRONG_SECRET);

      // 3. Override failure (invalid secret): rejects without mutating source config and cleans up sibling temp file
      const beforeWeakOverride = fs.readFileSync(fixture.configPath, "utf8");
      const overrideSecretFail = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_MAIN_SECRET: SHORT_SECRET,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      expect(overrideSecretFail.status).not.toBe(0);
      expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(
        beforeWeakOverride,
      );
      expect(listPrecheckTempFiles()).toEqual([]);

      // 4. Override failure (missing ./Dockerfile): proves Wrangler Dockerfile validation is NOT weakened,
      // reports original config path rather than temp filename, leaves source config intact, and cleans up temp file.
      fs.rmSync(dockerfilePath, { force: true });
      const beforeMissingDockerfile = fs.readFileSync(
        fixture.configPath,
        "utf8",
      );
      const missingDockerfileFail = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_SESSION_WINDOW_MINUTES: "45",
          },
        },
      );
      const missingDockerfileOutput =
        missingDockerfileFail.stdout + missingDockerfileFail.stderr;
      expect(missingDockerfileFail.status).not.toBe(0);
      expect(missingDockerfileOutput).toContain("./Dockerfile");
      expect(missingDockerfileOutput).toContain(fixture.configPath);
      expect(missingDockerfileOutput).not.toContain(".insightflare-precheck-");
      expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(
        beforeMissingDockerfile,
      );
      expect(listPrecheckTempFiles()).toEqual([]);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("cleans up partially written adjacent precheck temp files on ENOSPC and never deletes unrelated files on EEXIST collision", async () => {
    const fixture = createIsolatedWranglerFixture();
    try {
      const listPrecheckTempFiles = () =>
        fs
          .readdirSync(fixture.dir)
          .filter((name) => name.startsWith(".insightflare-precheck-"));

      const sampleContent = [
        'name = "insightflare-temp-test"',
        'compatibility_date = "2026-03-01"',
        "[vars]",
        `MAIN_SECRET = ${JSON.stringify(STRONG_SECRET)}`,
        "",
      ].join("\n");

      // 1. Success control: creates file adjacent to config with restrictive 0o600 mode (on POSIX) and removes it after callback
      let seenPath = "";
      let seenMode: number | undefined;
      const result = await withAdjacentTempPrecheckConfig(
        fixture.dir,
        sampleContent,
        async (tempConfigPath) => {
          seenPath = tempConfigPath;
          expect(path.dirname(tempConfigPath)).toBe(fixture.dir);
          expect(path.basename(tempConfigPath)).toMatch(
            /^\.insightflare-precheck-.*\.toml$/,
          );
          expect(fs.readFileSync(tempConfigPath, "utf8")).toBe(sampleContent);
          seenMode = fs.statSync(tempConfigPath).mode & 0o777;
          return "ok";
        },
      );
      expect(result).toBe("ok");
      expect(seenPath).not.toBe("");
      if (process.platform !== "win32") {
        expect(seenMode).toBe(0o600);
      }
      expect(fs.existsSync(seenPath)).toBe(false);
      expect(listPrecheckTempFiles()).toEqual([]);

      // 2. Partial-write failure (ENOSPC after 73 bytes): closes fd, unlinks partial temp file, does not run callback, propagates ENOSPC
      const closedFds: number[] = [];
      let openedFd: number | undefined;
      let writeAttempts = 0;
      const callbackSpy = vi.fn(async () => "unreachable");
      await expect(
        withAdjacentTempPrecheckConfig(
          fixture.dir,
          sampleContent,
          callbackSpy,
          {
            fsOps: {
              closeSync: (fd) => {
                closedFds.push(fd);
                fs.closeSync(fd);
              },
              openSync: (filePath, flags, mode) => {
                openedFd = fs.openSync(filePath, flags, mode);
                return openedFd;
              },
              rmSync: (filePath, rmOptions) => fs.rmSync(filePath, rmOptions),
              writeSync: ((
                fd: number,
                buffer: NodeJS.ArrayBufferView,
                offset?: number,
                length?: number,
              ) => {
                writeAttempts += 1;
                if (writeAttempts === 1) {
                  const partialBytes = Math.min(
                    73,
                    length ?? buffer.byteLength,
                  );
                  return fs.writeSync(fd, buffer, offset ?? 0, partialBytes);
                }
                const enospc = Object.assign(
                  new Error("ENOSPC: no space left on device, write"),
                  { code: "ENOSPC" },
                );
                throw enospc;
              }) as typeof fs.writeSync,
            },
          },
        ),
      ).rejects.toThrow(/ENOSPC/);
      expect(callbackSpy).not.toHaveBeenCalled();
      expect(openedFd).toBeTypeOf("number");
      expect(closedFds).toEqual([openedFd]);
      expect(listPrecheckTempFiles()).toEqual([]);

      // 3. EEXIST collision: fails without calling callback, closing, or deleting the pre-existing file
      const collidingName = ".insightflare-precheck-existing-collision.toml";
      const collidingPath = path.join(fixture.dir, collidingName);
      const unrelatedSentinel = "# unrelated pre-existing file must survive\n";
      fs.writeFileSync(collidingPath, unrelatedSentinel, "utf8");

      const rmSpy = vi.fn((filePath: fs.PathLike, rmOptions?: fs.RmOptions) =>
        fs.rmSync(filePath, rmOptions),
      );
      const closeSpy = vi.fn((fd: number) => fs.closeSync(fd));
      const collisionCallback = vi.fn(async () => "unreachable");
      await expect(
        withAdjacentTempPrecheckConfig(
          fixture.dir,
          sampleContent,
          collisionCallback,
          {
            fileName: collidingName,
            fsOps: {
              closeSync: closeSpy,
              openSync: (filePath, flags, mode) =>
                fs.openSync(filePath, flags, mode),
              rmSync: rmSpy,
              writeSync: fs.writeSync,
            },
          },
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(collisionCallback).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(collidingPath)).toBe(true);
      expect(fs.readFileSync(collidingPath, "utf8")).toBe(unrelatedSentinel);
      fs.rmSync(collidingPath, { force: true });

      // 4. End-to-end prebuild subprocess with injected partial 73-byte ENOSPC during .insightflare-precheck-*.toml write:
      // exits 1, leaves no partial temp file, and leaves source config intact.
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "MAIN_SECRET",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
        "INSIGHTFLARE_VAR_MAIN_SECRET",
        "INSIGHTFLARE_VAR_SESSION_WINDOW_MINUTES",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const baseContent = fs.readFileSync(fixture.configPath, "utf8");
      const weakConfiguredContent = `${baseContent}\n[vars]\nMAIN_SECRET = ${JSON.stringify(SHORT_SECRET)}\n`;
      fs.writeFileSync(fixture.configPath, weakConfiguredContent);

      const preloadPath = path.join(fixture.dir, "inject-enospc.cjs");
      fs.writeFileSync(
        preloadPath,
        [
          'const fs = require("node:fs");',
          "const origOpenSync = fs.openSync;",
          "const origWriteSync = fs.writeSync;",
          "const origCloseSync = fs.closeSync;",
          "const targetFds = new Map();",
          "fs.openSync = function patchedOpenSync(filePath, flags, mode) {",
          "  const fd = origOpenSync.call(fs, filePath, flags, mode);",
          '  if (typeof filePath === "string" && filePath.includes(".insightflare-precheck-")) {',
          "    targetFds.set(fd, 0);",
          "  }",
          "  return fd;",
          "};",
          "fs.writeSync = function patchedWriteSync(fd, buffer, offset, length, position) {",
          "  if (targetFds.has(fd)) {",
          "    const count = targetFds.get(fd);",
          "    targetFds.set(fd, count + 1);",
          "    if (count === 0) {",
          "      const partial = Math.min(73, typeof length === 'number' ? length : buffer.byteLength);",
          "      return origWriteSync.call(fs, fd, buffer, offset ?? 0, partial, position);",
          "    }",
          '    const err = new Error("ENOSPC: no space left on device, write");',
          '    err.code = "ENOSPC";',
          "    throw err;",
          "  }",
          "  return origWriteSync.apply(fs, arguments);",
          "};",
          "fs.closeSync = function patchedCloseSync(fd) {",
          "  targetFds.delete(fd);",
          "  return origCloseSync.call(fs, fd);",
          "};",
          "",
        ].join("\n"),
      );

      const enospcPrebuild = spawnSync(
        process.execPath,
        [
          tsxCli,
          "--require",
          preloadPath,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
            INSIGHTFLARE_VAR_MAIN_SECRET: STRONG_SECRET,
            MAIN_SECRET: STRONG_SECRET,
          },
        },
      );
      const enospcOutput = enospcPrebuild.stdout + enospcPrebuild.stderr;
      expect(enospcPrebuild.status).toBe(1);
      expect(enospcOutput).toContain("ENOSPC");
      expect(enospcOutput).not.toContain(STRONG_SECRET);
      expect(listPrecheckTempFiles()).toEqual([]);
      expect(fs.readFileSync(fixture.configPath, "utf8")).toBe(
        weakConfiguredContent,
      );
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("sanitizes raw values from malformed Wrangler diagnostics in check-env and prebuild stdout/stderr/logs while keeping safe field/path info", async () => {
    const fixture = createIsolatedWranglerFixture();
    const syntheticMarker = "SYNTHETIC_WRANGLER_LEAK_MARKER_9f8e7d6c";
    try {
      const malformedPath = path.join(fixture.dir, "wrangler.malformed.toml");
      fs.writeFileSync(
        malformedPath,
        [
          'name = "insightflare-malformed"',
          'compatibility_date = "2026-03-01"',
          `vars = ${JSON.stringify(syntheticMarker)}`,
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "",
        ].join("\n"),
      );

      // Direct unit check on sanitizeWranglerDiagnostic (including multiline & configLabel)
      const directSanitized = sanitizeWranglerDiagnostic(
        new Error(
          `Processing /tmp/temp.toml configuration:\n  - The field "vars" should be an object but got "LINE1\\n${syntheticMarker}\\n".\n  - Next safe hint`,
        ),
        malformedPath,
      );
      expect(directSanitized).toContain(malformedPath);
      expect(directSanitized).toContain('The field "vars" should be an object');
      expect(directSanitized).toContain("[REDACTED]");
      expect(directSanitized).toContain("Next safe hint");
      expect(directSanitized).not.toContain(syntheticMarker);

      // Direct checkEnvironmentVariables rejects with safe field/path info and no marker
      let checkErrorMessage = "";
      try {
        await checkEnvironmentVariables({
          configPath: malformedPath,
          runtimeSecretsAvailable: true,
          strict: true,
        });
      } catch (error: unknown) {
        checkErrorMessage =
          error instanceof Error ? error.message : String(error);
      }
      expect(checkErrorMessage).toContain('The field "vars"');
      expect(checkErrorMessage).toContain(malformedPath);
      expect(checkErrorMessage).not.toContain(syntheticMarker);

      // Full prebuild.ts invocation: marker must be absent from stdout, stderr, and log file
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "DEMO_MODE",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );

      const prebuildResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--dry-run",
          "--skip-sdk",
          "--config",
          malformedPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );

      const combinedOutput = prebuildResult.stdout + prebuildResult.stderr;
      expect(prebuildResult.status).not.toBe(0);
      expect(combinedOutput).toContain('The field "vars"');
      expect(combinedOutput).toContain(malformedPath);
      expect(combinedOutput).not.toContain(syntheticMarker);

      const logPathMatch = combinedOutput.match(/Full log:\s*(.+)/);
      expect(logPathMatch?.[1]).toBeTruthy();
      const logContent = fs.readFileSync(logPathMatch![1].trim(), "utf8");
      expect(logContent).toContain('The field "vars"');
      expect(logContent).not.toContain(syntheticMarker);
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("aligns package.json MAIN_SECRET deploy metadata with the 32-character requirement", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"),
    ) as {
      cloudflare?: { bindings?: { MAIN_SECRET?: { description?: string } } };
    };
    const description =
      pkg.cloudflare?.bindings?.MAIN_SECRET?.description ?? "";
    expect(description).toContain("32 characters");
    expect(description).not.toContain("16 characters");
  });

  it("rejects deployWorker on a v0.8.0 config missing TASK_RUNNER_DO and allows DISABLE_CRON_TASKS = 1", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-deploy-task-runner-"),
    );
    try {
      const v080Config = path.join(root, "wrangler.v080.toml");
      fs.writeFileSync(
        v080Config,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "INGEST_DO"',
          'class_name = "IngestDurableObject"',
          "[[migrations]]",
          'tag = "v1"',
          'new_sqlite_classes = ["IngestDurableObject"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
        ].join("\n"),
      );

      const calls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "cf", "--config", v080Config, "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-v080.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              calls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(
        /TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/,
      );
      expect(calls).toHaveLength(0);

      const disabledCronConfig = path.join(root, "wrangler.disabled-cron.toml");
      fs.writeFileSync(
        disabledCronConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DISABLE_CRON_TASKS = "1"',
        ].join("\n"),
      );
      await deployWorker(
        ["--target", "cf", "--config", disabledCronConfig, "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-disabled.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            calls.push(args.slice(1));
          },
        },
        root,
      );
      expect(calls).toHaveLength(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects prebuild on renamed-away TaskRunner without mutating config or running D1 migrations, and allows rename-back or DISABLE_CRON_TASKS = 1", () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-prebuild-task-runner-"),
    );
    try {
      const migrationsDir = path.join(dir, "migrations");
      fs.mkdirSync(migrationsDir, { recursive: true });
      fs.writeFileSync(
        path.join(migrationsDir, "0001_init.sql"),
        "CREATE TABLE IF NOT EXISTS _fixture_check (id INTEGER PRIMARY KEY);\n",
      );
      fs.symlinkSync(
        path.join(ROOT_DIR, "node_modules"),
        path.join(dir, "node_modules"),
        "dir",
      );

      const stripEnvKeys = new Set([
        "CF_PAGES",
        "CF_BUILD_ID",
        "CF_BUILD_TOKEN",
        "CLOUDFLARE_BUILD_ID",
        "CLOUDFLARE_BUILD_TOKEN",
        "WORKERS_CI",
        "INSIGHTFLARE_D1_DATABASE",
        "INSIGHTFLARE_D1_DATABASE_NAME",
        "D1_DATABASE_NAME",
        "INSIGHTFLARE_WRANGLER_CONFIG",
        "INSIGHTFLARE_ENV",
        "CLOUDFLARE_ENV",
        "DAILY_SALT_SECRET",
        "DEMO_MODE",
        "DISABLE_CRON_TASKS",
      ]);
      const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !stripEnvKeys.has(key)),
      );
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );

      // 1. Renamed-away TaskRunner fails before config overrides or D1 migrations
      const renamedAwayPath = path.join(dir, "wrangler.renamed-away.toml");
      const renamedAwayContent =
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[migrations]]",
          'tag = "v6"',
          'renamed_classes = [{ from = "TaskRunner", to = "LegacyRunner" }]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n";
      fs.writeFileSync(renamedAwayPath, renamedAwayContent);

      const rejected = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--skip-sdk",
          "--config",
          renamedAwayPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            MAIN_SECRET: STRONG_SECRET,
            INSIGHTFLARE_D1_DATABASE_NAME: "should-not-be-written",
          },
        },
      );
      expect(rejected.status).not.toBe(0);
      expect(rejected.stdout + rejected.stderr).toMatch(
        /TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/,
      );
      expect(rejected.stdout + rejected.stderr).not.toContain(
        "Applying D1 migrations",
      );
      expect(rejected.stdout + rejected.stderr).not.toContain(
        "D1 migrations applied",
      );
      expect(fs.readFileSync(renamedAwayPath, "utf8")).toBe(renamedAwayContent);
      expect(fs.existsSync(path.join(dir, ".wrangler"))).toBe(false);

      // 2. Env override disabling DISABLE_CRON_TASKS=1 rolls back config mutation and skips D1 migrations
      const overriddenInvalidPath = path.join(
        dir,
        "wrangler.override-invalid.toml",
      );
      const overriddenInvalidContent =
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DISABLE_CRON_TASKS = "1"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n";
      fs.writeFileSync(overriddenInvalidPath, overriddenInvalidContent);

      const overrideRejected = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--skip-sdk",
          "--config",
          overriddenInvalidPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            MAIN_SECRET: STRONG_SECRET,
            DISABLE_CRON_TASKS: "0",
          },
        },
      );
      expect(overrideRejected.status).not.toBe(0);
      expect(overrideRejected.stdout + overrideRejected.stderr).toMatch(
        /TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/,
      );
      expect(overrideRejected.stdout + overrideRejected.stderr).toContain(
        overriddenInvalidPath,
      );
      expect(overrideRejected.stdout + overrideRejected.stderr).not.toContain(
        "Applying D1 migrations",
      );
      expect(fs.readFileSync(overriddenInvalidPath, "utf8")).toBe(
        overriddenInvalidContent,
      );
      expect(fs.existsSync(path.join(dir, ".wrangler"))).toBe(false);

      // 3. Rename-back restoration passes prebuild cleanly
      const renamedBackPath = path.join(dir, "wrangler.renamed-back.toml");
      fs.writeFileSync(
        renamedBackPath,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[migrations]]",
          'tag = "v6"',
          'renamed_classes = [{ from = "TaskRunner", to = "LegacyRunner" }]',
          "[[migrations]]",
          'tag = "v7"',
          'renamed_classes = [{ from = "LegacyRunner", to = "TaskRunner" }]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n",
      );

      const accepted = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          renamedBackPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);

      // 4. Explicit file-defined DISABLE_CRON_TASKS = "1" passes prebuild cleanly without TASK_RUNNER_DO
      const disabledAccepted = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          overriddenInvalidPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(
        disabledAccepted.status,
        disabledAccepted.stdout + disabledAccepted.stderr,
      ).toBe(0);

      // 5. Old TOML lacking TASK_RUNNER_DO and with DISABLE_CRON_TASKS unset passes when env sets DISABLE_CRON_TASKS=1
      const unsetCronPath = path.join(dir, "wrangler.unset-cron.toml");
      fs.writeFileSync(
        unsetCronPath,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "INGEST_DO"',
          'class_name = "IngestDurableObject"',
          "[[migrations]]",
          'tag = "v1"',
          'new_sqlite_classes = ["IngestDurableObject"]',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n",
      );

      const envDisabledFromUnset = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          unsetCronPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            DISABLE_CRON_TASKS: "1",
          },
        },
      );
      expect(
        envDisabledFromUnset.status,
        envDisabledFromUnset.stdout + envDisabledFromUnset.stderr,
      ).toBe(0);
      expect(fs.readFileSync(unsetCronPath, "utf8")).toContain(
        'DISABLE_CRON_TASKS = "1"',
      );

      // 6. Old TOML lacking TASK_RUNNER_DO with file DISABLE_CRON_TASKS = "0" passes when env overrides DISABLE_CRON_TASKS=1
      const zeroCronPath = path.join(dir, "wrangler.zero-cron.toml");
      fs.writeFileSync(
        zeroCronPath,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DISABLE_CRON_TASKS = "0"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n",
      );

      const envDisabledFromZero = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--config",
          zeroCronPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            DISABLE_CRON_TASKS: "1",
          },
        },
      );
      expect(
        envDisabledFromZero.status,
        envDisabledFromZero.stdout + envDisabledFromZero.stderr,
      ).toBe(0);
      expect(fs.readFileSync(zeroCronPath, "utf8")).toContain(
        'DISABLE_CRON_TASKS = "1"',
      );

      // 7. Named environment lacking TASK_RUNNER_DO passes when env sets DISABLE_CRON_TASKS=1
      const namedEnvCronPath = path.join(dir, "wrangler.named-env-cron.toml");
      fs.writeFileSync(
        namedEnvCronPath,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[env.staging]",
          'name = "insightflare-staging"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "insightflare-staging"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          `migrations_dir = ${JSON.stringify(migrationsDir)}`,
        ].join("\n") + "\n",
      );

      const namedEnvDisabled = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "cf",
          "--dry-run",
          "--skip-sdk",
          "--env",
          "staging",
          "--config",
          namedEnvCronPath,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...cleanEnv,
            DISABLE_CRON_TASKS: "1",
          },
        },
      );
      expect(
        namedEnvDisabled.status,
        namedEnvDisabled.stdout + namedEnvDisabled.stderr,
      ).toBe(0);
      const updatedNamedContent = fs.readFileSync(namedEnvCronPath, "utf8");
      expect(updatedNamedContent).toContain("[env.staging.vars]");
      expect(updatedNamedContent).toContain('DISABLE_CRON_TASKS = "1"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails closed on default deployWorker when dist/server/wrangler.json lacks build provenance", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-deploy-missing-provenance-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      const generated = path.join(root, "dist", "server", "wrangler.json");
      fs.mkdirSync(path.dirname(generated), { recursive: true });
      fs.writeFileSync(
        generated,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "01234567-89ab-cdef-0123-456789abcdef",
              database_name: "prod-db",
            },
          ],
          durable_objects: {
            bindings: [{ name: "TASK_RUNNER_DO", class_name: "TaskRunner" }],
          },
          main: "./index.js",
          migrations: [{ tag: "v5", new_sqlite_classes: ["TaskRunner"] }],
          name: "insightflare-prod",
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "prod.example.org" }],
        }),
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const defaultCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-demo-missing-provenance.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              defaultCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/no build provenance/);
      expect(defaultCalls).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes dist/server/wrangler.json and provenance when post-vite build checks fail", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-build-cleanup-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const clientAsset = path.join(root, "dist", "client", "assets", "app.js");

      const emitViteOutput = () => {
        fs.mkdirSync(path.dirname(generated), { recursive: true });
        fs.writeFileSync(
          generated,
          JSON.stringify({
            main: "./index.js",
            name: "insightflare-demo",
            no_bundle: true,
          }),
        );
        writeGeneratedArtifactProvenance({
          artifactPath: generated,
          sourceConfigPath: demoConfig,
          target: "demo",
        });
        fs.mkdirSync(path.dirname(clientAsset), { recursive: true });
        fs.writeFileSync(clientAsset, "export default 1;\n");
      };

      // 1. Failure in scripts/prune-server-output.ts removes wrangler.json and provenance while preserving dist/client
      const pruneFailBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...pruneFailBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                emitViteOutput();
                return;
              }
              if (
                args.some((arg) =>
                  arg.endsWith(path.join("scripts", "prune-server-output.ts")),
                )
              ) {
                throw new Error("simulated prune failure");
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/simulated prune failure/);
      expect(fs.existsSync(generated)).toBe(false);
      expect(fs.existsSync(provenance)).toBe(false);
      expect(fs.existsSync(clientAsset)).toBe(true);

      // 2. Failure in verifyClientLocaleChunks removes wrangler.json and provenance while preserving dist/client
      const localeFailBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...localeFailBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                emitViteOutput();
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/Missing per-locale client chunks/);
      expect(fs.existsSync(generated)).toBe(false);
      expect(fs.existsSync(provenance)).toBe(false);
      expect(fs.existsSync(clientAsset)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks default deploy after failed build, preserves clean/explicit deploy semantics, and recovers after verified rebuild", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-build-fail-deploy-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const marker = failedBuildMarkerPath(root);
      const assetsDir = path.join(root, "dist", "client", "assets");

      // 1. Intentionally clean/no-build workspace (no dist/, no marker) still allows default source-config fallback.
      const cleanCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-clean.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            cleanCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(cleanCalls).toEqual([
        ["deploy", "--config", demoConfig, "--dry-run", "--minify"],
      ]);

      // 2. Simulated post-Vite prune failure removes generated config/provenance and writes failed-build marker.
      const emitViteOutput = (withLocaleChunks: boolean) => {
        fs.mkdirSync(path.dirname(generated), { recursive: true });
        fs.writeFileSync(
          generated,
          JSON.stringify({
            main: "./index.js",
            name: "insightflare-demo",
            no_bundle: true,
          }),
        );
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.writeFileSync(path.join(assetsDir, "app.js"), "export default 1;\n");
        if (withLocaleChunks) {
          for (const locale of SUPPORTED_LOCALES) {
            fs.writeFileSync(
              path.join(assetsDir, `locale-${locale}-test.js`),
              "export default {};\n",
            );
          }
        }
      };

      const failBuildBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...failBuildBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                emitViteOutput(true);
                return;
              }
              if (
                args.some((arg) =>
                  arg.endsWith(path.join("scripts", "prune-server-output.ts")),
                )
              ) {
                throw new Error("original prune failure");
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/original prune failure/);
      expect(fs.existsSync(generated)).toBe(false);
      expect(fs.existsSync(provenance)).toBe(false);
      expect(fs.existsSync(marker)).toBe(true);

      // 3. Consecutive default deploy MUST fail closed before fallback and dispatch zero child commands.
      const blockedDefaultCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-after-fail.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedDefaultCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/last build failed.*original prune failure/);
      expect(blockedDefaultCalls).toHaveLength(0);

      // 4. Explicit --config semantics remain unchanged when an operator passes a config explicitly.
      const explicitCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--config", demoConfig, "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-explicit.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            explicitCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(explicitCalls).toEqual([
        ["deploy", "--config", demoConfig, "--dry-run", "--minify"],
      ]);

      // 5. Successful verified rebuild clears the marker and restores default deploy of the generated artifact.
      const rebuildBase = createRuntime("build", "Build");
      await buildWorker(
        ["--target", "demo", "--skip-packages", "--skip-prebuild"],
        {
          ...rebuildBase,
          runCommand: async (_cmd, args) => {
            if (args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))) {
              emitViteOutput(true);
            }
          },
        },
        {},
        root,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(provenance)).toBe(true);

      const recoveredCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-recovered.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            recoveredCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(recoveredCalls).toEqual([
        ["deploy", "--config", generated, "--dry-run"],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("attempts cleanup independently when removing dist/server/wrangler.json fails with EISDIR and preserves the original build error", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-build-cleanup-eisdir-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const marker = failedBuildMarkerPath(root);
      const warnings: string[] = [];

      const base = createRuntime("build", "Build");
      const rlog = Object.assign(Object.create(base.rlog), {
        warn: (message: unknown) => {
          warnings.push(String(message));
        },
      });

      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...base,
            rlog,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                // Real filesystem fault: nonempty directory at dist/server/wrangler.json causes rmSync({ force: true }) to throw ERR_FS_EISDIR.
                fs.mkdirSync(generated, { recursive: true });
                fs.writeFileSync(
                  path.join(generated, "blocker.txt"),
                  "nonempty-dir",
                );
                fs.mkdirSync(path.dirname(provenance), { recursive: true });
                fs.writeFileSync(provenance, '{"version":1}\n');
                return;
              }
              if (
                args.some((arg) =>
                  arg.endsWith(path.join("scripts", "prune-server-output.ts")),
                )
              ) {
                throw new Error("original prune failure");
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/original prune failure/);

      // Original prune failure is preserved, provenance sidecar was independently removed,
      // cleanup failure was diagnosed separately, and the failed-build marker blocks default deploy.
      expect(fs.existsSync(provenance)).toBe(false);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
      expect(
        warnings.some(
          (line) =>
            line.includes("Failed to clean up build artifact") &&
            line.includes(generated),
        ),
      ).toBe(true);

      const blockedCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-after-eisdir.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/last build failed.*original prune failure/);
      expect(blockedCalls).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists an in-progress marker outside dist/, blocks default deploy on uncaught process termination at Vite start, and recovers after verified rebuild", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-build-uncaught-exit-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const marker = failedBuildMarkerPath(root);
      const distDir = path.join(root, "dist");
      const assetsDir = path.join(root, "dist", "client", "assets");

      // Marker must live outside dist/ so wiping dist/ on rebuild cannot erase it.
      expect(path.relative(distDir, marker).startsWith("..")).toBe(true);

      // 1. Caught Vite failure records marker and blocks default deploy.
      const firstFailBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...firstFailBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                // While Vite is running, the in-progress marker already exists and blocks default deploy.
                expect(fs.existsSync(marker)).toBe(true);
                const inFlightCalls: string[][] = [];
                await expect(
                  deployWorker(
                    ["--target", "demo", "--dry-run"],
                    {
                      logFilePath: path.join(root, "deploy-in-flight.log"),
                      rlog: { info: vi.fn() },
                      runCommand: async (_, deployArgs) => {
                        inFlightCalls.push(deployArgs);
                      },
                    },
                    root,
                  ),
                ).rejects.toThrow(/last build did not complete/);
                expect(inFlightCalls).toHaveLength(0);
                throw new Error("initial vite failure");
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/initial vite failure/);
      expect(fs.existsSync(marker)).toBe(true);

      // 2. Start a rebuild in a real child process and abruptly terminate (exit 86) at Vite start.
      //    The catch block never runs, yet the in-progress marker outside dist/ MUST survive.
      const tsxCli = path.join(
        ROOT_DIR,
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      );
      const buildModuleUrl = pathToFileURL(
        path.join(ROOT_DIR, "scripts", "build.ts"),
      ).href;
      const runtimeModuleUrl = pathToFileURL(
        path.join(ROOT_DIR, "scripts", "shared", "deploy-runtime.ts"),
      ).href;
      const crashResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          "-e",
          [
            `import path from "node:path";`,
            `import { buildWorker } from ${JSON.stringify(buildModuleUrl)};`,
            `import { createRuntime } from ${JSON.stringify(runtimeModuleUrl)};`,
            `(async () => {`,
            `  const base = createRuntime("build", "Build");`,
            `  await buildWorker(`,
            `    ["--target", "demo", "--skip-packages", "--skip-prebuild"],`,
            `    {`,
            `      ...base,`,
            `      runCommand: async (_cmd, args) => {`,
            `        if (args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))) {`,
            `          process.exit(86);`,
            `        }`,
            `      },`,
            `    },`,
            `    {},`,
            `    ${JSON.stringify(root)},`,
            `  );`,
            `})().catch((error) => {`,
            `  console.error(error);`,
            `  process.exit(1);`,
            `});`,
          ].join("\n"),
        ],
        {
          cwd: ROOT_DIR,
          encoding: "utf8",
        },
      );
      expect(crashResult.status, crashResult.stderr).toBe(86);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(generated)).toBe(false);

      // 3. Next default dry-run MUST refuse (0 dispatches) instead of falling back to wrangler.demo.toml.
      const afterCrashCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-after-exit86.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              afterCrashCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/last build did not complete/);
      expect(afterCrashCalls).toHaveLength(0);

      // 4. Explicit --config still works despite the incomplete-build marker.
      const explicitCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--config", demoConfig, "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-explicit-after-exit86.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            explicitCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(explicitCalls).toEqual([
        ["deploy", "--config", demoConfig, "--dry-run", "--minify"],
      ]);

      // 5. Successful verified rebuild clears the marker and restores default deploy of generated config.
      const rebuildBase = createRuntime("build", "Build");
      await buildWorker(
        ["--target", "demo", "--skip-packages", "--skip-prebuild"],
        {
          ...rebuildBase,
          runCommand: async (_cmd, args) => {
            if (args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))) {
              fs.mkdirSync(path.dirname(generated), { recursive: true });
              fs.writeFileSync(
                generated,
                JSON.stringify({
                  main: "./index.js",
                  name: "insightflare-demo",
                  no_bundle: true,
                }),
              );
              fs.mkdirSync(assetsDir, { recursive: true });
              for (const locale of SUPPORTED_LOCALES) {
                fs.writeFileSync(
                  path.join(assetsDir, `locale-${locale}-test.js`),
                  "export default {};\n",
                );
              }
            }
          },
        },
        {},
        root,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(provenance)).toBe(true);

      const recoveredCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-recovered-after-exit86.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            recoveredCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(recoveredCalls).toEqual([
        ["deploy", "--config", generated, "--dry-run"],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails closed when the in-progress marker cannot be created before build starts and when Vite/prune succeed without dist/server/wrangler.json", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-build-missing-config-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const marker = failedBuildMarkerPath(root);
      const assetsDir = path.join(root, "dist", "client", "assets");

      // 1. Marker cannot be created (blocker file at .cache): fail closed before wiping dist/ or starting Vite.
      const sentinelDistFile = path.join(root, "dist", "sentinel.txt");
      fs.mkdirSync(path.dirname(sentinelDistFile), { recursive: true });
      fs.writeFileSync(sentinelDistFile, "keep-me\n");
      fs.writeFileSync(path.dirname(marker), "not-a-directory\n");

      const blockedViteCalls: string[][] = [];
      const markerFailBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...markerFailBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some(
                  (arg) =>
                    arg.endsWith(path.join("bin", "vite.js")) ||
                    arg.endsWith(
                      path.join("scripts", "prune-server-output.ts"),
                    ),
                )
              ) {
                blockedViteCalls.push(args);
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow();
      expect(blockedViteCalls).toHaveLength(0);
      expect(fs.existsSync(sentinelDistFile)).toBe(true);
      fs.rmSync(path.dirname(marker), { force: true });

      // 2. Vite + prune succeed and locale chunks exist, but dist/server/wrangler.json is missing:
      //    buildWorker MUST fail, keep the marker, and default deploy MUST refuse (0 dispatches).
      const missingConfigBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "demo", "--skip-packages", "--skip-prebuild"],
          {
            ...missingConfigBase,
            runCommand: async (_cmd, args) => {
              if (
                args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))
              ) {
                fs.mkdirSync(assetsDir, { recursive: true });
                for (const locale of SUPPORTED_LOCALES) {
                  fs.writeFileSync(
                    path.join(assetsDir, `locale-${locale}-test.js`),
                    "export default {};\n",
                  );
                }
              }
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/Expected generated Wrangler config/);
      expect(fs.existsSync(generated)).toBe(false);
      expect(fs.existsSync(provenance)).toBe(false);
      expect(fs.existsSync(marker)).toBe(true);

      const blockedDefaultCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-after-missing-config.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedDefaultCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(
        /last build failed.*Expected generated Wrangler config/,
      );
      expect(blockedDefaultCalls).toHaveLength(0);

      // 3. Subsequent verified rebuild producing dist/server/wrangler.json + locale chunks clears marker and restores default deploy.
      const recoverBase = createRuntime("build", "Build");
      await buildWorker(
        ["--target", "demo", "--skip-packages", "--skip-prebuild"],
        {
          ...recoverBase,
          runCommand: async (_cmd, args) => {
            if (args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))) {
              fs.mkdirSync(path.dirname(generated), { recursive: true });
              fs.writeFileSync(
                generated,
                JSON.stringify({
                  main: "./index.js",
                  name: "insightflare-demo",
                  no_bundle: true,
                }),
              );
              fs.mkdirSync(assetsDir, { recursive: true });
              for (const locale of SUPPORTED_LOCALES) {
                fs.writeFileSync(
                  path.join(assetsDir, `locale-${locale}-test.js`),
                  "export default {};\n",
                );
              }
            }
          },
        },
        {},
        root,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(provenance)).toBe(true);

      const recoveredCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-recovered-missing-config.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            recoveredCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(recoveredCalls).toEqual([
        ["deploy", "--config", generated, "--dry-run"],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks default deploy after a real Stage-3 prebuild failure (with no dist or an old verified dist) while preserving clean, validation-error, and explicit --config behavior", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-prebuild-fail-deploy-"),
    );
    try {
      const demoConfig = path.join(root, "wrangler.demo.toml");
      fs.writeFileSync(
        demoConfig,
        [
          'name = "insightflare-demo"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DEMO_MODE = "1"',
        ].join("\n") + "\n",
      );

      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_ENV", undefined);
      vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);

      const generated = path.join(root, "dist", "server", "wrangler.json");
      const provenance = generatedArtifactProvenancePath(generated);
      const marker = failedBuildMarkerPath(root);
      const buildMetaPath = path.join(root, ".cache", "build-meta.json");
      const assetsDir = path.join(root, "dist", "client", "assets");

      // 1. Clean never-built control is allowed and falls back to wrangler.demo.toml.
      const cleanCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-clean-control.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            cleanCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(cleanCalls).toEqual([
        ["deploy", "--config", demoConfig, "--dry-run", "--minify"],
      ]);

      // 2. Target/config validation failure happens BEFORE marker creation and leaves the clean workspace untouched.
      const invalidBase = createRuntime("build", "Build");
      await expect(
        buildWorker(
          ["--target", "invalid-target"],
          {
            ...invalidBase,
            runCommand: async () => {
              throw new Error("should not execute build stages");
            },
          },
          {},
          root,
        ),
      ).rejects.toThrow(/Unsupported target/);
      expect(fs.existsSync(marker)).toBe(false);

      const createRealPrebuildBuildRuntime = (
        viteCalls: string[][],
        emitVerifiedViteOutput: boolean,
      ) => {
        const base = createRuntime("build", "Build");
        return {
          ...base,
          runCommand: async (
            cmd: string,
            args: string[],
            cmdEnv?: NodeJS.ProcessEnv,
            cwd?: string,
            displayCommand?: string,
          ) => {
            if (
              args.some((arg) =>
                arg.endsWith(path.join("scripts", "check-skills.ts")),
              )
            ) {
              return;
            }
            if (
              args.some((arg) =>
                arg.endsWith(path.join("scripts", "prebuild.ts")),
              )
            ) {
              await base.runCommand(cmd, args, cmdEnv, root, displayCommand);
              return;
            }
            if (args.some((arg) => arg.endsWith(path.join("bin", "vite.js")))) {
              viteCalls.push(args);
              if (emitVerifiedViteOutput) {
                fs.mkdirSync(path.dirname(generated), { recursive: true });
                fs.writeFileSync(
                  generated,
                  JSON.stringify({
                    main: "./index.js",
                    name: "insightflare-demo",
                    no_bundle: true,
                  }),
                );
                fs.mkdirSync(assetsDir, { recursive: true });
                for (const locale of SUPPORTED_LOCALES) {
                  fs.writeFileSync(
                    path.join(assetsDir, `locale-${locale}-test.js`),
                    "export default {};\n",
                  );
                }
              }
              return;
            }
            if (
              args.some((arg) =>
                arg.endsWith(path.join("scripts", "prune-server-output.ts")),
              )
            ) {
              return;
            }
            await base.runCommand(cmd, args, cmdEnv, cwd, displayCommand);
          },
        };
      };

      // 3. Real Stage-3 prebuild.ts failure with no dist/ (make .cache/build-meta.json a directory):
      //    prebuild metadata write fails with exit 1, Vite never runs, marker is written,
      //    and default deployWorker refuses with 0 dispatches.
      fs.mkdirSync(buildMetaPath, { recursive: true });
      const viteCallsNoDist: string[][] = [];
      await expect(
        buildWorker(
          ["--target", "demo", "--dry-run", "--skip-packages", "--skip-sdk"],
          createRealPrebuildBuildRuntime(viteCallsNoDist, false),
          {},
          root,
        ),
      ).rejects.toThrow(/Command failed with exit code 1/);
      expect(viteCallsNoDist).toHaveLength(0);
      expect(fs.existsSync(marker)).toBe(true);
      expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({
        status: "failed",
        target: "demo",
      });

      const blockedNoDistCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(root, "deploy-after-prebuild-fail.log"),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedNoDistCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/last build failed/);
      expect(blockedNoDistCalls).toHaveLength(0);

      // Explicit --config remains allowed.
      const explicitAfterPrebuildFail: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--config", demoConfig, "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-explicit-prebuild-fail.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            explicitAfterPrebuildFail.push(args.slice(1));
          },
        },
        root,
      );
      expect(explicitAfterPrebuildFail).toEqual([
        ["deploy", "--config", demoConfig, "--dry-run", "--minify"],
      ]);

      // 4. Remove blocker and run a verified build -> marker clears and default deploy selects dist/server/wrangler.json.
      fs.rmSync(buildMetaPath, { recursive: true, force: true });
      const viteCallsFirstSuccess: string[][] = [];
      await buildWorker(
        ["--target", "demo", "--dry-run", "--skip-packages", "--skip-sdk"],
        createRealPrebuildBuildRuntime(viteCallsFirstSuccess, true),
        {},
        root,
      );
      expect(viteCallsFirstSuccess).toHaveLength(1);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(provenance)).toBe(true);

      // 5. Real Stage-3 prebuild.ts failure with an existing old verified dist/ MUST ALSO block default deploy
      //    (must not silently select the stale verified artifact).
      fs.rmSync(buildMetaPath, { recursive: true, force: true });
      fs.mkdirSync(buildMetaPath, { recursive: true });
      const viteCallsStaleDist: string[][] = [];
      await expect(
        buildWorker(
          ["--target", "demo", "--dry-run", "--skip-packages", "--skip-sdk"],
          createRealPrebuildBuildRuntime(viteCallsStaleDist, false),
          {},
          root,
        ),
      ).rejects.toThrow(/Command failed with exit code 1/);
      expect(viteCallsStaleDist).toHaveLength(0);
      expect(fs.existsSync(generated)).toBe(true);
      expect(fs.existsSync(provenance)).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);

      const blockedStaleDistCalls: string[][] = [];
      await expect(
        deployWorker(
          ["--target", "demo", "--dry-run"],
          {
            logFilePath: path.join(
              root,
              "deploy-after-stale-prebuild-fail.log",
            ),
            rlog: { info: vi.fn() },
            runCommand: async (_, args) => {
              blockedStaleDistCalls.push(args);
            },
          },
          root,
        ),
      ).rejects.toThrow(/last build failed/);
      expect(blockedStaleDistCalls).toHaveLength(0);

      // 6. Removing the blocker and completing a verified rebuild clears the marker and restores default deploy.
      fs.rmSync(buildMetaPath, { recursive: true, force: true });
      const viteCallsFinalSuccess: string[][] = [];
      await buildWorker(
        ["--target", "demo", "--dry-run", "--skip-packages", "--skip-sdk"],
        createRealPrebuildBuildRuntime(viteCallsFinalSuccess, true),
        {},
        root,
      );
      expect(viteCallsFinalSuccess).toHaveLength(1);
      expect(fs.existsSync(marker)).toBe(false);

      const recoveredCalls: string[][] = [];
      await deployWorker(
        ["--target", "demo", "--dry-run"],
        {
          logFilePath: path.join(root, "deploy-recovered-prebuild.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            recoveredCalls.push(args.slice(1));
          },
        },
        root,
      );
      expect(recoveredCalls).toEqual([
        ["deploy", "--config", generated, "--dry-run"],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

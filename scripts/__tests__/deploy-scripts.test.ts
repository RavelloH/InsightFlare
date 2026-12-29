import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cloudflare } from "@cloudflare/vite-plugin";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildWorker, prebuildArgs } from "../build";
import {
  checkEnvironmentVariables,
  hasUsableSecretSource,
  loadDevVars,
  parseDevVars,
  resolveCheckEnv,
  validateSecret,
} from "../check-env";
import {
  assertDbEnvironment,
  parseDbOptions,
  resolveDbTarget,
  wranglerArgs as dbWranglerArgs,
} from "../db";
import { deployWorker } from "../deploy";
import {
  isInteractiveAction,
  isReadOnlyAction,
  parseOpsOptions,
  wranglerArgs as opsWranglerArgs,
} from "../ops";
import {
  migrationArgs,
  runtimeSecretsAvailable,
  shouldPrecheck,
} from "../prebuild";
import { deployArgs, publishWorker } from "../publish";
import { createRuntime, parseCommonOptions } from "../shared/deploy-runtime";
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

  it("executes local prebuild --skip-sdk using .dev.vars and .dev.vars.<env> without MAIN_SECRET in process.env", () => {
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
          `MAIN_SECRET=${LOW_ENTROPY_SECRET}`,
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(fixture.dir, ".dev.vars.staging"),
        [
          "# Staging overrides .dev.vars",
          `MAIN_SECRET="${envSpecificSecret}" # trailing comment`,
          'BOOTSTRAP_ADMIN_PASSWORD="strong-local-admin-password"',
          "",
        ].join("\n"),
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

      // Default env reads weak MAIN_SECRET from .dev.vars and fails strict precheck.
      const defaultResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          path.join(ROOT_DIR, "scripts", "prebuild.ts"),
          "--target",
          "local",
          "--skip-sdk",
          "--dry-run",
          "--config",
          fixture.configPath,
        ],
        {
          cwd: fixture.dir,
          encoding: "utf8",
          env: cleanEnv,
        },
      );
      expect(defaultResult.status).toBe(1);
      expect(defaultResult.stdout + defaultResult.stderr).not.toContain(
        LOW_ENTROPY_SECRET,
      );

      // Named --env staging loads .dev.vars.staging overriding .dev.vars and succeeds.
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
      fs.mkdirSync(path.dirname(generated), { recursive: true });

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
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "stats.example.org" }],
        }),
      );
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
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "staging.example.org" }],
          targetEnvironment: "staging",
        }),
      );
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
          no_bundle: true,
          routes: [{ custom_domain: true, pattern: "stats.example.org" }],
        }),
      );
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

  it("forwards --config and --database in publish.ts deployArgs when explicitly supplied via CLI or env", () => {
    const cliArgv = [
      "--target",
      "cf",
      "--config",
      "custom.toml",
      "--database",
      "custom-db",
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
    expect(cliForwarded).toContain("--env");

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

  it("parses .dev.vars syntax and ignores comments, blank lines, and empty assignments", () => {
    const parsed = parseDevVars(
      [
        "\uFEFF# Top comment",
        "",
        "   # Indented comment",
        "MAIN_SECRET=",
        'EMPTY_DOUBLE=""',
        "EMPTY_SINGLE=''",
        `UNQUOTED_HASH=${STRONG_SECRET}`,
        `INLINE_COMMENT=${STRONG_SECRET} # trailing note`,
        "EQUALS_IN_VALUE=abc=def==",
        'DOUBLE_QUOTED="line1\\nline2=val#kept" # comment after quote',
        "SINGLE_QUOTED='literal\\nval=1#kept' # comment after single quote",
        "export EXPORTED_KEY=exported=value",
      ].join("\r\n"),
    );

    expect(parsed).toEqual({
      DOUBLE_QUOTED: "line1\nline2=val#kept",
      EQUALS_IN_VALUE: "abc=def==",
      EXPORTED_KEY: "exported=value",
      INLINE_COMMENT: STRONG_SECRET,
      SINGLE_QUOTED: "literal\\nval=1#kept",
      UNQUOTED_HASH: STRONG_SECRET,
    });
    expect(parsed.MAIN_SECRET).toBeUndefined();
    expect(parsed.EMPTY_DOUBLE).toBeUndefined();
    expect(parsed.EMPTY_SINGLE).toBeUndefined();
  });

  it("applies process.env > .dev.vars.<env> > .dev.vars precedence without mutating process.env", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insightflare-devvars-"));
    try {
      const envSecret = "Z8x#4vB2nM!9qW6eR1tY5uI0oP3aS7dF";

      // Missing files are treated as empty without failing loadDevVars.
      expect(loadDevVars(dir)).toEqual({});
      expect(loadDevVars(dir, "staging")).toEqual({});

      // Empty assignment from .dev.vars.example still fails strict validation.
      fs.writeFileSync(
        path.join(dir, ".dev.vars"),
        "MAIN_SECRET=\nBOOTSTRAP_ADMIN_PASSWORD=\n",
      );
      vi.stubEnv("DEMO_MODE", undefined);
      vi.stubEnv("MAIN_SECRET", undefined);
      vi.stubEnv("DAILY_SALT_SECRET", undefined);
      vi.stubEnv("BOOTSTRAP_ADMIN_PASSWORD", undefined);

      await expect(
        checkEnvironmentVariables({
          devVarsDir: dir,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // Weak secret in .dev.vars is rejected when not overridden.
      fs.writeFileSync(
        path.join(dir, ".dev.vars"),
        `MAIN_SECRET=${LOW_ENTROPY_SECRET}\n`,
      );
      await expect(
        checkEnvironmentVariables({
          devVarsDir: dir,
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).rejects.toThrow(/missing or invalid/);

      // .dev.vars.<env> overrides .dev.vars.
      fs.writeFileSync(
        path.join(dir, ".dev.vars.staging"),
        `MAIN_SECRET=${envSecret}\n`,
      );
      const mergedStaging = resolveCheckEnv(
        { devVarsDir: dir, envName: "staging" },
        {},
      );
      expect(mergedStaging.MAIN_SECRET).toBe(envSecret);

      await expect(
        checkEnvironmentVariables({
          devVarsDir: dir,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // process.env is never mutated by loading .dev.vars.
      expect(process.env.MAIN_SECRET).toBeUndefined();

      // process.env overrides both .dev.vars and .dev.vars.<env> (even if .dev.vars is weak).
      fs.writeFileSync(
        path.join(dir, ".dev.vars.staging"),
        `MAIN_SECRET=${SHORT_SECRET}\n`,
      );
      vi.stubEnv("MAIN_SECRET", STRONG_SECRET);
      const mergedWithProcessEnv = resolveCheckEnv(
        { devVarsDir: dir, envName: "staging" },
        { MAIN_SECRET: STRONG_SECRET },
      );
      expect(mergedWithProcessEnv.MAIN_SECRET).toBe(STRONG_SECRET);

      await expect(
        checkEnvironmentVariables({
          devVarsDir: dir,
          envName: "staging",
          runtimeSecretsAvailable: true,
          strict: true,
        }),
      ).resolves.toBeUndefined();

      // Omitting devVarsDir (as cf target does) ignores .dev.vars completely.
      vi.stubEnv("MAIN_SECRET", undefined);
      await expect(
        checkEnvironmentVariables({
          runtimeSecretsAvailable: false,
          strict: true,
        }),
      ).resolves.toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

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
});

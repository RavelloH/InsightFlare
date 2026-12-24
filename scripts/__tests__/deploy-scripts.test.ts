import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { prebuildArgs } from "../build";
import {
  checkEnvironmentVariables,
  hasUsableSecretSource,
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
  parseOpsOptions,
  wranglerArgs as opsWranglerArgs,
} from "../ops";
import {
  migrationArgs,
  runtimeSecretsAvailable,
  shouldPrecheck,
} from "../prebuild";
import { buildArgs, deployArgs } from "../publish";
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
    } finally {
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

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
});

describe("build.ts and publish.ts argument forwarding", () => {
  it("omits --database in build.ts prebuildArgs unless explicitly supplied", () => {
    const defaultArgs = prebuildArgs(parseCommonOptions(["--target", "cf"]));
    expect(defaultArgs).not.toContain("--database");

    const explicitArgs = prebuildArgs(
      parseCommonOptions([
        "--target",
        "cf",
        "--env",
        "ravelloh",
        "--database",
        "DB",
      ]),
    );
    expect(explicitArgs).toContain("--database");
    expect(explicitArgs[explicitArgs.indexOf("--database") + 1]).toBe("DB");
    expect(explicitArgs).toContain("--env");
  });

  it("omits --config and --database in publish.ts deployArgs by default so deploy.ts uses dist/server/wrangler.json", async () => {
    const argv = ["--target", "cf", "--dry-run"];
    const options = parseCommonOptions(argv);
    expect(buildArgs(options)).not.toContain("--database");

    const forwarded = deployArgs(options, argv, {});
    expect(forwarded).not.toContain("--config");
    expect(forwarded).not.toContain("--database");
    expect(forwarded).toContain("--dry-run");

    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflare-publish-"),
    );
    try {
      const generated = path.join(root, "dist", "server", "wrangler.json");
      fs.mkdirSync(path.dirname(generated), { recursive: true });
      fs.writeFileSync(
        generated,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "01234567-89ab-cdef-0123-456789abcdef",
              database_name: "custom-db",
            },
          ],
          main: "./index.js",
        }),
      );
      const calls: string[][] = [];
      await deployWorker(
        forwarded.slice(2),
        {
          logFilePath: path.join(root, "deploy.log"),
          rlog: { info: vi.fn() },
          runCommand: async (_, args) => {
            calls.push(args.slice(1));
          },
        },
        root,
      );
      expect(calls[0]).toEqual(["deploy", "--config", generated, "--dry-run"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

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

  it("permits explicit local --target cf in db.ts while blocking accidental remote execution when --target is omitted", () => {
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
    const explicitArgv = ["--target", "cf", "--action", "migrate"];
    expect(() =>
      assertDbEnvironment(parseDbOptions(explicitArgv), explicitArgv, runtime),
    ).not.toThrow();

    const implicitArgv = ["--action", "migrate"];
    expect(() =>
      assertDbEnvironment(parseDbOptions(implicitArgv), implicitArgv, runtime),
    ).toThrow(/explicit --target cf/);
  });

  it("resolves ops.ts d1:create target and selects interactive stdio for secret and tail", () => {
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
});

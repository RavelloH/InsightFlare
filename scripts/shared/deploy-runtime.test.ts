import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadEnv } from "vite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import {
  assertBuildConfigAllowed,
  assertConfigNotInBuildOutput,
  assertGeneratedArtifactMatchesSourceConfig,
  createRuntime,
  generatedArtifactProvenancePath,
  hasFlag,
  parseCommonOptions,
  readGeneratedArtifactProvenance,
  resolveD1CreateName,
  resolveD1DatabaseTarget,
  resolveEnvName,
  resolveViteBuildMode,
  targetEnv,
  validateEffectiveWranglerEnv,
  validateTaskRunnerBinding,
  writeGeneratedArtifactProvenance,
} from "./deploy-runtime";
import { ROOT_DIR } from "./paths";

const envDir = mkdtempSync(join(tmpdir(), "insightflare-build-mode-"));
afterAll(() => rmSync(envDir, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Vite build mode", () => {
  it.each([
    ["cf", "production"],
    ["demo", "demo"],
    ["local", "development"],
  ] as const)("maps %s to the supported %s mode", (target, expectedMode) => {
    const mode = resolveViteBuildMode(target);
    expect(mode).toBe(expectedMode);
    expect(() =>
      loadEnv(mode, envDir, "INSIGHTFLARE_MODE_TEST_"),
    ).not.toThrow();
  });
});

describe("parseCommonOptions", () => {
  it("keeps database undefined unless explicitly passed on the CLI", () => {
    vi.stubEnv("INSIGHTFLARE_D1_DATABASE", "env-db");
    vi.stubEnv("INSIGHTFLARE_D1_DATABASE_NAME", "env-db-name");
    vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);
    vi.stubEnv("INSIGHTFLARE_ENV", undefined);

    const options = parseCommonOptions(["--target", "local"]);
    expect(options.database).toBeUndefined();
    expect(options.config).toBe("wrangler.toml");
    expect(options.target).toBe("local");
  });

  it("captures explicit --database CLI overrides", () => {
    expect(
      parseCommonOptions(["--target", "cf", "--database", "DB"]).database,
    ).toBe("DB");
    expect(
      parseCommonOptions(["--target", "cf", "--database=custom-db"]).database,
    ).toBe("custom-db");
  });

  it("unifies --env, INSIGHTFLARE_ENV, and inherited CLOUDFLARE_ENV resolution including explicit overrides and empty values", () => {
    // CLOUDFLARE_ENV-only
    expect(resolveEnvName([], { CLOUDFLARE_ENV: "staging" })).toBe("staging");
    expect(
      parseCommonOptions(["--target", "cf"], { CLOUDFLARE_ENV: "staging" })
        .envName,
    ).toBe("staging");

    // INSIGHTFLARE_ENV overrides CLOUDFLARE_ENV; empty/whitespace INSIGHTFLARE_ENV falls through to CLOUDFLARE_ENV
    expect(
      resolveEnvName([], {
        CLOUDFLARE_ENV: "staging",
        INSIGHTFLARE_ENV: "preview",
      }),
    ).toBe("preview");
    expect(
      resolveEnvName([], {
        CLOUDFLARE_ENV: "staging",
        INSIGHTFLARE_ENV: "   ",
      }),
    ).toBe("staging");

    // Empty/whitespace CLOUDFLARE_ENV normalizes to undefined
    expect(resolveEnvName([], { CLOUDFLARE_ENV: "" })).toBeUndefined();
    expect(resolveEnvName([], { CLOUDFLARE_ENV: "   " })).toBeUndefined();

    // Explicit --env overrides both env vars
    expect(
      resolveEnvName(["--env", "canary"], {
        CLOUDFLARE_ENV: "staging",
        INSIGHTFLARE_ENV: "preview",
      }),
    ).toBe("canary");

    // Explicit empty --env="" or --env "" clears inherited env vars to default top-level
    expect(
      resolveEnvName(["--env="], {
        CLOUDFLARE_ENV: "staging",
        INSIGHTFLARE_ENV: "preview",
      }),
    ).toBeUndefined();
    expect(
      resolveEnvName(["--env", ""], { CLOUDFLARE_ENV: "staging" }),
    ).toBeUndefined();
    expect(
      resolveEnvName(["--env", "   "], { CLOUDFLARE_ENV: "staging" }),
    ).toBeUndefined();

    // targetEnv with syncEnv keeps child CLOUDFLARE_ENV / INSIGHTFLARE_ENV aligned
    vi.stubEnv("CLOUDFLARE_ENV", "staging");
    vi.stubEnv("INSIGHTFLARE_ENV", "preview");
    const cleared = targetEnv("cf", { envName: undefined, syncEnv: true });
    expect(cleared.CLOUDFLARE_ENV).toBeUndefined();
    expect(cleared.INSIGHTFLARE_ENV).toBeUndefined();

    const pinned = targetEnv("cf", { envName: "canary", syncEnv: true });
    expect(pinned.CLOUDFLARE_ENV).toBe("canary");
    expect(pinned.INSIGHTFLARE_ENV).toBe("canary");
  });

  it("rejects valued boolean flags (equals and separated) in hasFlag and parseCommonOptions while preserving bare flags and valued string options", () => {
    expect(hasFlag(["--dry-run"], "dry-run")).toBe(true);
    expect(hasFlag(["--dry-run", "--target", "cf"], "dry-run")).toBe(true);
    expect(hasFlag(["--target", "cf"], "dry-run")).toBe(false);
    expect(hasFlag(["--skip-packages"], "skip-packages")).toBe(true);
    expect(
      hasFlag(["--skip-packages", "--target", "cf"], "skip-packages"),
    ).toBe(true);

    for (const [flag, args] of [
      ["dry-run", ["--dry-run=true"]],
      ["dry-run", ["--dry-run=false"]],
      ["dry-run", ["--dry-run="]],
      ["dry-run", ["--dry-run", "true"]],
      ["dry-run", ["--dry-run", "false"]],
      ["dry-run", ["--dry-run", "FALSE"]],
      ["allow-remote", ["--allow-remote=true"]],
      ["allow-remote", ["--allow-remote=false"]],
      ["allow-remote", ["--allow-remote", "true"]],
      ["allow-remote", ["--allow-remote", "false"]],
      ["allow-remote", ["--allow-remote", "0"]],
      ["allow-remote", ["--allow-remote", ""]],
      ["skip-prebuild", ["--skip-prebuild=true"]],
      ["skip-prebuild", ["--skip-prebuild", "false"]],
      ["skip-sdk", ["--skip-sdk=false"]],
      ["skip-sdk", ["--skip-sdk", "true"]],
      ["skip-packages", ["--skip-packages=true"]],
      ["skip-packages", ["--skip-packages", "false"]],
    ] as const) {
      expect(() => hasFlag([...args], flag)).toThrow(
        `Use --${flag} without a value`,
      );
      expect(() => hasFlag([`--${flag}`, ...args], flag)).toThrow(
        `Use --${flag} without a value`,
      );
    }

    for (const [flag, args] of [
      ["dry-run", ["--dry-run=true"]],
      ["dry-run", ["--dry-run=false"]],
      ["dry-run", ["--dry-run="]],
      ["dry-run", ["--dry-run", "true"]],
      ["dry-run", ["--dry-run", "false"]],
      ["allow-remote", ["--allow-remote=true"]],
      ["allow-remote", ["--allow-remote=false"]],
      ["allow-remote", ["--allow-remote", "true"]],
      ["allow-remote", ["--allow-remote", "false"]],
      ["skip-prebuild", ["--skip-prebuild=true"]],
      ["skip-prebuild", ["--skip-prebuild", "false"]],
      ["skip-sdk", ["--skip-sdk=true"]],
      ["skip-sdk", ["--skip-sdk", "false"]],
    ] as const) {
      expect(() => parseCommonOptions(["--target", "cf", ...args])).toThrow(
        `Use --${flag} without a value`,
      );
    }

    const valid = parseCommonOptions([
      "--target=cf",
      "--config=wrangler.custom.toml",
      "--database=custom-db",
      "--env=staging",
      "--dry-run",
      "--allow-remote",
      "--skip-prebuild",
      "--skip-sdk",
    ]);
    expect(valid).toEqual({
      allowRemote: true,
      config: "wrangler.custom.toml",
      database: "custom-db",
      dryRun: true,
      envName: "staging",
      skipPrebuild: true,
      skipSdk: true,
      target: "cf",
    });

    const validSeparatedStringOptions = parseCommonOptions([
      "--allow-remote",
      "--target",
      "cf",
      "--dry-run",
      "--database",
      "false",
      "--env",
      "true",
      "--skip-prebuild",
      "--config",
      "wrangler.custom.toml",
    ]);
    expect(validSeparatedStringOptions).toEqual({
      allowRemote: true,
      config: "wrangler.custom.toml",
      database: "false",
      dryRun: true,
      envName: "true",
      skipPrebuild: true,
      skipSdk: false,
      target: "cf",
    });
  });
});

describe("D1 target resolution", () => {
  it("resolves default, custom, env-scoped, missing database_name, and explicit targets", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-resolve-"));
    try {
      const configPath = join(dir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "my-custom-prod-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "",
          "[env.staging]",
          'name = "insightflare-staging"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-analytics-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          "",
          "[env.nameless]",
          'name = "insightflare-nameless"',
          "[[env.nameless.d1_databases]]",
          'binding = "DB"',
          'database_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"',
        ].join("\n"),
      );

      expect(resolveD1DatabaseTarget(configPath)).toBe("my-custom-prod-db");
      expect(resolveD1DatabaseTarget(configPath, "staging")).toBe(
        "staging-analytics-db",
      );
      expect(resolveD1DatabaseTarget(configPath, "nameless")).toBe("DB");
      expect(resolveD1DatabaseTarget(configPath, undefined, "DB")).toBe("DB");
      expect(() => resolveD1DatabaseTarget(configPath, "missing")).toThrow(
        /missing/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous DB and selected database_name alias collisions in Wrangler config", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-collision-"));
    try {
      const dbCollisionPath = join(dir, "db-collision.toml");
      writeFileSync(
        dbCollisionPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "primary-db"',
          "[[d1_databases]]",
          'binding = "OTHER"',
          'database_name = "DB"',
        ].join("\n"),
      );
      expect(() => resolveD1DatabaseTarget(dbCollisionPath)).toThrow(/unique/);

      const nameVsBindingPath = join(dir, "name-vs-binding.toml");
      writeFileSync(
        nameVsBindingPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "custom-db"',
          'database_name = "other-db"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "custom-db"',
        ].join("\n"),
      );
      expect(() => resolveD1DatabaseTarget(nameVsBindingPath)).toThrow(
        /unique/,
      );
      expect(() =>
        resolveD1DatabaseTarget(nameVsBindingPath, undefined, "custom-db"),
      ).toThrow(/Ambiguous/);

      const duplicateNamePath = join(dir, "duplicate-name.toml");
      writeFileSync(
        duplicateNamePath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "OTHER"',
          'database_name = "shared-db"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "shared-db"',
        ].join("\n"),
      );
      expect(() => resolveD1DatabaseTarget(duplicateNamePath)).toThrow(
        /unique/,
      );
      expect(() =>
        resolveD1DatabaseTarget(duplicateNamePath, undefined, "shared-db"),
      ).toThrow(/Ambiguous/);

      // Conflicting aliases in one environment vs clean bindings in another
      const crossEnvPath = join(dir, "cross-env-collision.toml");
      writeFileSync(
        crossEnvPath,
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
          "",
          "[env.preview]",
          'name = "insightflare-preview"',
          "[[env.preview.d1_databases]]",
          'binding = "DB"',
          'database_name = "preview-db"',
        ].join("\n"),
      );
      expect(resolveD1DatabaseTarget(crossEnvPath)).toBe("default-db");
      expect(resolveD1DatabaseTarget(crossEnvPath, "preview")).toBe(
        "preview-db",
      );
      expect(() => resolveD1DatabaseTarget(crossEnvPath, "staging")).toThrow(
        /unique/,
      );
      expect(() =>
        resolveD1DatabaseTarget(crossEnvPath, "staging", "staging-db"),
      ).toThrow(/Ambiguous/);

      // Flattened named-env artifact must reject default or mismatched env before reading top-level DB
      const flattenedStagingPath = join(dir, "flattened-staging.json");
      writeFileSync(
        flattenedStagingPath,
        JSON.stringify({
          d1_databases: [
            {
              binding: "DB",
              database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              database_name: "staging-db",
            },
          ],
          definedEnvironments: ["staging", "preview"],
          main: "./index.js",
          no_bundle: true,
          targetEnvironment: "staging",
          topLevelName: "insightflare",
        }),
      );
      expect(() =>
        validateEffectiveWranglerEnv(flattenedStagingPath, undefined),
      ).toThrow(/environment "staging", not the default environment/);
      expect(() =>
        resolveD1DatabaseTarget(flattenedStagingPath, undefined),
      ).toThrow(/environment "staging", not the default environment/);
      expect(() =>
        resolveD1DatabaseTarget(flattenedStagingPath, undefined, "DB"),
      ).toThrow(/environment "staging", not the default environment/);
      expect(() =>
        resolveD1DatabaseTarget(flattenedStagingPath, "preview"),
      ).toThrow(/environment "staging", not "preview"/);
      expect(
        validateEffectiveWranglerEnv(flattenedStagingPath, "staging"),
      ).toEqual({
        effectiveEnvName: undefined,
        flattenedGeneratedEnv: true,
        isFlattenedArtifact: true,
      });
      expect(resolveD1DatabaseTarget(flattenedStagingPath, "staging")).toBe(
        "staging-db",
      );

      // Build/publish guards reject dist/ configs (including symlinks) and flattened artifacts
      const distArtifact = join(dir, "dist", "server", "wrangler.json");
      const distLink = join(dir, "linked-dist-wrangler.json");
      const siblingDistOther = join(dir, "dist-other", "wrangler.toml");
      mkdirSync(join(dir, "dist", "server"), { recursive: true });
      mkdirSync(join(dir, "dist-other"), { recursive: true });
      writeFileSync(distArtifact, readFileSync(flattenedStagingPath, "utf8"));
      symlinkSync(distArtifact, distLink);
      writeFileSync(siblingDistOther, 'name = "sibling"\n');

      expect(() =>
        assertConfigNotInBuildOutput("dist/server/wrangler.json", dir),
      ).toThrow(/cleaned build output directory.*pnpm run deploy/);
      expect(() =>
        assertConfigNotInBuildOutput("dist/custom.toml", dir),
      ).toThrow(/cleaned build output directory/);
      expect(() => assertConfigNotInBuildOutput(distLink, dir)).toThrow(
        /cleaned build output directory/,
      );
      expect(() =>
        assertConfigNotInBuildOutput(siblingDistOther, dir),
      ).not.toThrow();
      expect(() =>
        assertBuildConfigAllowed(distArtifact, "staging", dir),
      ).toThrow(/cleaned build output directory.*pnpm run deploy/);
      expect(() =>
        assertBuildConfigAllowed(flattenedStagingPath, "staging", dir),
      ).toThrow(/flattened generated Wrangler artifact.*pnpm run deploy/);
      expect(() =>
        assertBuildConfigAllowed(flattenedStagingPath, undefined, dir),
      ).toThrow(/environment "staging", not the default environment/);
      expect(
        assertBuildConfigAllowed(siblingDistOther, undefined, dir),
      ).toEqual({
        effectiveEnvName: undefined,
        flattenedGeneratedEnv: false,
        isFlattenedArtifact: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves D1 create name with explicit, config, env override, and default fallbacks", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-create-"));
    try {
      const missingConfig = join(dir, "missing.toml");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: {},
        }),
      ).toBe("insightflare");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: { INSIGHTFLARE_D1_DATABASE_NAME: "from-env-db" },
        }),
      ).toBe("from-env-db");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: {
            INSIGHTFLARE_D1_DATABASE_NAME: "global-db",
            INSIGHTFLARE_STAGING_D1_DATABASE_NAME: "staging-env-db",
          },
          envName: "staging",
        }),
      ).toBe("staging-env-db");

      const configPath = join(dir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "configured-db"',
        ].join("\n"),
      );
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
        }),
      ).toBe("configured-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: { INSIGHTFLARE_D1_DATABASE_NAME: "from-env-db" },
        }),
      ).toBe("from-env-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
          explicitDatabase: "explicit-db",
        }),
      ).toBe("explicit-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
          explicitDatabase: "explicit-db",
          explicitName: "explicit-name",
        }),
      ).toBe("explicit-name");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("execution environment guards and interactive stdio", () => {
  it("requires --allow-remote for mutating local CF commands, allows dry-run/readOnly locally, and preserves CF CI guards", () => {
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

    for (const script of [
      "ops",
      "db",
      "deploy",
      "publish",
      "build",
      "prebuild",
    ]) {
      const runtime = createRuntime(script, script);
      expect(() =>
        runtime.assertEnvironment(parseCommonOptions(["--target", "cf"])),
      ).toThrow(/--allow-remote/);
      expect(() => runtime.assertEnvironment(parseCommonOptions([]))).toThrow(
        /--allow-remote/,
      );
      expect(() =>
        runtime.assertEnvironment(
          parseCommonOptions(["--target", "cf", "--allow-remote"]),
        ),
      ).not.toThrow();
    }

    for (const script of ["build", "prebuild", "deploy", "publish"]) {
      const runtime = createRuntime(script, script);
      expect(() =>
        runtime.assertEnvironment(
          parseCommonOptions(["--target", "cf", "--dry-run"]),
        ),
      ).not.toThrow();
    }

    for (const script of ["db", "ops"]) {
      const runtime = createRuntime(script, script);
      expect(() =>
        runtime.assertEnvironment(
          parseCommonOptions(["--target", "cf", "--dry-run"]),
        ),
      ).toThrow(/--allow-remote/);
      expect(() =>
        runtime.assertEnvironment(parseCommonOptions(["--target", "cf"]), {
          readOnly: true,
        }),
      ).not.toThrow();
    }

    const previewRuntime = createRuntime("preview", "Preview");
    expect(() =>
      previewRuntime.assertEnvironment(
        parseCommonOptions(["--target", "cf", "--allow-remote"]),
      ),
    ).toThrow(/Refusing to run preview:cf/);

    vi.stubEnv("WORKERS_CI", "1");
    const buildRuntime = createRuntime("build", "Build");
    expect(() =>
      buildRuntime.assertEnvironment(parseCommonOptions(["--target", "cf"])),
    ).not.toThrow();
    expect(() =>
      buildRuntime.assertEnvironment(parseCommonOptions(["--target", "local"])),
    ).toThrow(/Refusing to run build:local/);
  });

  it("does not write child stdout or stderr to the log file in interactive mode", async () => {
    const runtime = createRuntime("ops", "Operations");
    const secretMarker = "SUPER_SECRET_INTERACTIVE_TOKEN_987654321";

    await runtime.runCommand(
      process.execPath,
      ["-e", `process.stdout.write(${JSON.stringify(secretMarker)})`],
      process.env,
      envDir,
      "node interactive-secret-check",
      { interactive: true },
    );
    expect(readFileSync(runtime.logFilePath, "utf8")).not.toContain(
      secretMarker,
    );

    const capturedMarker = "CAPTURED_NON_INTERACTIVE_OUTPUT";
    await runtime.runCommand(
      process.execPath,
      ["-e", `process.stdout.write(${JSON.stringify(capturedMarker)})`],
      process.env,
      envDir,
      "node piped-output-check",
    );
    expect(readFileSync(runtime.logFilePath, "utf8")).toContain(capturedMarker);
  });
});

describe("validateTaskRunnerBinding", () => {
  it("passes for repository wrangler.toml, wrangler.dev.toml, and wrangler.demo.toml", () => {
    expect(() =>
      validateTaskRunnerBinding(join(ROOT_DIR, "wrangler.toml"), {
        target: "cf",
      }),
    ).not.toThrow();
    expect(() =>
      validateTaskRunnerBinding(join(ROOT_DIR, "wrangler.toml"), {
        envName: "ravelloh",
        target: "cf",
      }),
    ).not.toThrow();
    expect(() =>
      validateTaskRunnerBinding(join(ROOT_DIR, "wrangler.dev.toml"), {
        target: "local",
      }),
    ).not.toThrow();
    expect(() =>
      validateTaskRunnerBinding(join(ROOT_DIR, "wrangler.demo.toml"), {
        target: "demo",
      }),
    ).not.toThrow();
    // wrangler.demo.toml also sets DISABLE_CRON_TASKS = "1", so it passes even for non-demo targets
    expect(() =>
      validateTaskRunnerBinding(join(ROOT_DIR, "wrangler.demo.toml"), {
        target: "cf",
      }),
    ).not.toThrow();
  });

  it("rejects v0.8.0 configs missing TASK_RUNNER_DO or migration v5 with an error naming both requirements", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-task-runner-check-"));
    try {
      const v080Config = join(dir, "wrangler-v080.toml");
      writeFileSync(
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
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(v080Config, { target: "cf" }),
      ).toThrow(/TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/);

      const missingMigrationConfig = join(dir, "wrangler-no-v5.toml");
      writeFileSync(
        missingMigrationConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v1"',
          'new_sqlite_classes = ["IngestDurableObject"]',
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(missingMigrationConfig, { target: "cf" }),
      ).toThrow(/TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/);

      const missingBindingConfig = join(dir, "wrangler-no-binding.toml");
      writeFileSync(
        missingBindingConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(missingBindingConfig, { target: "cf" }),
      ).toThrow(/TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/);

      const disabledCronConfig = join(dir, "wrangler-disabled-cron.toml");
      writeFileSync(
        disabledCronConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[vars]",
          'DISABLE_CRON_TASKS = "1"',
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(disabledCronConfig, { target: "cf" }),
      ).not.toThrow();
      expect(() =>
        validateTaskRunnerBinding(v080Config, { target: "demo" }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluates final effective migration state for rename-away rejection, rename-back restoration, and named environments", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-task-runner-rename-"));
    try {
      const renamedAwayConfig = join(dir, "wrangler-renamed-away.toml");
      writeFileSync(
        renamedAwayConfig,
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
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(renamedAwayConfig, { target: "cf" }),
      ).toThrow(/TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/);

      const renamedBackConfig = join(dir, "wrangler-renamed-back.toml");
      writeFileSync(
        renamedBackConfig,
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
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(renamedBackConfig, { target: "cf" }),
      ).not.toThrow();

      const deletedThenRenamedConfig = join(
        dir,
        "wrangler-deleted-then-renamed.toml",
      );
      writeFileSync(
        deletedThenRenamedConfig,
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
          'deleted_classes = ["LegacyRunner"]',
          "[[migrations]]",
          'tag = "v8"',
          'renamed_classes = [{ from = "LegacyRunner", to = "TaskRunner" }]',
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(deletedThenRenamedConfig, { target: "cf" }),
      ).toThrow(/TASK_RUNNER_DO[\s\S]*class_name = "TaskRunner"[\s\S]*v5/);

      const multiEnvConfig = join(dir, "wrangler-multi-env.toml");
      writeFileSync(
        multiEnvConfig,
        [
          'name = "insightflare"',
          'compatibility_date = "2026-03-01"',
          "[[durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "",
          "[env.stale]",
          'name = "insightflare-stale"',
          "[[env.stale.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.stale.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.stale.migrations]]",
          'tag = "v6"',
          'renamed_classes = [{ from = "TaskRunner", to = "LegacyRunner" }]',
          "",
          "[env.restored]",
          'name = "insightflare-restored"',
          "[[env.restored.durable_objects.bindings]]",
          'name = "TASK_RUNNER_DO"',
          'class_name = "TaskRunner"',
          "[[env.restored.migrations]]",
          'tag = "v5"',
          'new_sqlite_classes = ["TaskRunner"]',
          "[[env.restored.migrations]]",
          'tag = "v6"',
          'renamed_classes = [{ from = "TaskRunner", to = "LegacyRunner" }]',
          "[[env.restored.migrations]]",
          'tag = "v7"',
          'renamed_classes = [{ from = "LegacyRunner", to = "TaskRunner" }]',
          "",
          "[env.cron_disabled]",
          'name = "insightflare-cron-disabled"',
          "[env.cron_disabled.vars]",
          'DISABLE_CRON_TASKS = "1"',
        ].join("\n"),
      );
      expect(() =>
        validateTaskRunnerBinding(multiEnvConfig, {
          envName: "stale",
          target: "cf",
        }),
      ).toThrow(/environment "stale"[\s\S]*TASK_RUNNER_DO/);
      expect(() =>
        validateTaskRunnerBinding(multiEnvConfig, {
          envName: "restored",
          target: "cf",
        }),
      ).not.toThrow();
      expect(() =>
        validateTaskRunnerBinding(multiEnvConfig, {
          envName: "cron_disabled",
          target: "cf",
        }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds generated artifacts to exact source configs and rejects missing, stale, or mismatched targets", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-artifact-identity-"));
    try {
      const serverDir = join(dir, "dist", "server");
      mkdirSync(serverDir, { recursive: true });
      const artifactPath = join(serverDir, "wrangler.json");
      const sourceA = join(dir, "wrangler.alpha.toml");
      const sourceB = join(dir, "wrangler.beta.jsonc");

      writeFileSync(
        sourceA,
        [
          'name = "insightflare-alpha"',
          'compatibility_date = "2026-03-01"',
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
          'pattern = "alpha.example.org"',
          "custom_domain = true",
        ].join("\n") + "\n",
      );
      writeFileSync(
        sourceB,
        `{
  // Distinct staging target sharing the same env name
  "name": "insightflare-beta",
  "compatibility_date": "2026-03-01",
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
      "routes": [{ "pattern": "beta.example.org", "custom_domain": true }]
    }
  }
}\n`,
      );

      const alphaArtifact = {
        d1_databases: [
          {
            binding: "DB",
            database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            database_name: "alpha-staging-db",
          },
        ],
        definedEnvironments: ["staging"],
        durable_objects: {
          bindings: [{ class_name: "TaskRunner", name: "TASK_RUNNER_DO" }],
        },
        main: "./index.js",
        migrations: [{ new_sqlite_classes: ["TaskRunner"], tag: "v5" }],
        name: "insightflare-alpha-staging",
        no_bundle: true,
        routes: [{ custom_domain: true, pattern: "alpha.example.org" }],
        targetEnvironment: "staging",
        topLevelName: "insightflare-alpha",
      };
      writeFileSync(artifactPath, JSON.stringify(alphaArtifact));

      // 1. Missing provenance fails closed when required
      expect(readGeneratedArtifactProvenance(artifactPath)).toBeNull();
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceA,
          target: "cf",
        }),
      ).toThrow(/no build provenance/);

      // 2. Semantic mismatch checks reject differing worker, DB, and public origin even without provenance
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: false,
          sourceConfigPath: sourceB,
          target: "cf",
        }),
      ).toThrow(
        /worker name[\s\S]*D1 database bindings[\s\S]*public origin \/ routes/,
      );

      // 3. Matching provenance passes for sourceA, rejects sourceB (same env name "staging") and wrong target
      const written = writeGeneratedArtifactProvenance({
        artifactPath,
        envName: "staging",
        sourceConfigPath: sourceA,
        target: "cf",
      });
      expect(readGeneratedArtifactProvenance(artifactPath)).toEqual(written);
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceA,
          target: "cf",
        }),
      ).not.toThrow();

      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceB,
          target: "cf",
        }),
      ).toThrow(/was built from/);

      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceA,
          target: "demo",
        }),
      ).toThrow(/target "cf", not "demo"/);

      // 4. Stale artifact after editing sourceA is rejected
      writeFileSync(
        sourceA,
        readFileSync(sourceA, "utf8").replace(
          "alpha.example.org",
          "alpha-edited.example.org",
        ),
      );
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceA,
          target: "cf",
        }),
      ).toThrow(/changed after/);

      // 5. Tampered artifact after provenance write is rejected
      writeGeneratedArtifactProvenance({
        artifactPath,
        envName: "staging",
        sourceConfigPath: sourceA,
        target: "cf",
      });
      writeFileSync(
        artifactPath,
        JSON.stringify({
          ...alphaArtifact,
          name: "insightflare-tampered-staging",
        }),
      );
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: sourceA,
          target: "cf",
        }),
      ).toThrow(/modified after build/);

      // 6. Malformed provenance metadata is rejected
      writeFileSync(generatedArtifactProvenancePath(artifactPath), "{invalid");
      expect(() => readGeneratedArtifactProvenance(artifactPath)).toThrow(
        /Malformed build provenance/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compares effective Wrangler routes across root route/routes inheritance and explicit env routes:[] override", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-route-inheritance-"));
    try {
      const serverDir = join(dir, "dist", "server");
      mkdirSync(serverDir, { recursive: true });
      const artifactPath = join(serverDir, "wrangler.json");
      const inheritedRoutesSource = join(dir, "wrangler.inherited-routes.toml");
      const inheritedSingleRouteSource = join(
        dir,
        "wrangler.inherited-route.toml",
      );
      const emptyOverrideSource = join(dir, "wrangler.empty-override.jsonc");

      writeFileSync(
        inheritedRoutesSource,
        [
          'name = "insightflare-root"',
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

      writeFileSync(
        inheritedSingleRouteSource,
        [
          'name = "insightflare-root"',
          'compatibility_date = "2026-03-01"',
          'route = { pattern = "single.example.com", custom_domain = true }',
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

      writeFileSync(
        emptyOverrideSource,
        `{
  "name": "insightflare-root",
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

      const baseArtifact = {
        d1_databases: [
          {
            binding: "DB",
            database_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            database_name: "staging-db",
          },
        ],
        definedEnvironments: ["staging"],
        durable_objects: {
          bindings: [{ class_name: "TaskRunner", name: "TASK_RUNNER_DO" }],
        },
        main: "./index.js",
        migrations: [{ new_sqlite_classes: ["TaskRunner"], tag: "v5" }],
        name: "staging-worker",
        no_bundle: true,
        targetEnvironment: "staging",
        topLevelName: "insightflare-root",
      };

      // 1. Named env omitting routes inherits root routes
      writeFileSync(
        artifactPath,
        JSON.stringify({
          ...baseArtifact,
          routes: [{ custom_domain: true, pattern: "staging.example.com" }],
        }),
      );
      // Artifact that still has inherited routes MUST fail closed against explicit env routes:[] override
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: false,
          sourceConfigPath: emptyOverrideSource,
          target: "cf",
        }),
      ).toThrow(/public origin \/ routes/);

      writeGeneratedArtifactProvenance({
        artifactPath,
        envName: "staging",
        sourceConfigPath: inheritedRoutesSource,
        target: "cf",
      });
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: inheritedRoutesSource,
          target: "cf",
        }),
      ).not.toThrow();

      // 2. Named env omitting route inherits root route
      writeFileSync(
        artifactPath,
        JSON.stringify({
          ...baseArtifact,
          route: { custom_domain: true, pattern: "single.example.com" },
        }),
      );
      writeGeneratedArtifactProvenance({
        artifactPath,
        envName: "staging",
        sourceConfigPath: inheritedSingleRouteSource,
        target: "cf",
      });
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: inheritedSingleRouteSource,
          target: "cf",
        }),
      ).not.toThrow();

      // 3. Explicit env routes:[] overrides root routes inheritance
      rmSync(generatedArtifactProvenancePath(artifactPath));
      writeFileSync(
        artifactPath,
        JSON.stringify({
          ...baseArtifact,
          routes: [],
        }),
      );
      // Artifact with empty routes MUST fail closed against source that inherits root routes
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: false,
          sourceConfigPath: inheritedRoutesSource,
          target: "cf",
        }),
      ).toThrow(/public origin \/ routes/);

      writeGeneratedArtifactProvenance({
        artifactPath,
        envName: "staging",
        sourceConfigPath: emptyOverrideSource,
        target: "cf",
      });
      expect(() =>
        assertGeneratedArtifactMatchesSourceConfig({
          artifactPath,
          envName: "staging",
          requireProvenance: true,
          sourceConfigPath: emptyOverrideSource,
          target: "cf",
        }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

#!/usr/bin/env tsx

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  type CommonOptions,
  createRuntime,
  type DeployTarget,
  localCli,
  parseCommonOptions,
  resolveConfigPath,
  resolveD1DatabaseTarget,
  targetEnv,
  validateEffectiveWranglerEnv,
  validateTaskRunnerBinding,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";
import { checkEnvironmentVariables } from "./check-env";
import { applyWranglerEnvOverrides } from "./wrangler-env-overrides";

type PrebuildRuntime = ReturnType<typeof createRuntime>;

function migrationMode(
  target: DeployTarget,
  dryRun = false,
): "local" | "none" | "remote" {
  if (dryRun) return "none";
  if (target === "local") return "local";
  if (target === "cf") return "remote";
  return "none";
}

export function shouldPrecheck(target: DeployTarget): boolean {
  return target === "local" || target === "cf";
}

export function runtimeSecretsAvailable(target: DeployTarget): boolean {
  return target === "local";
}

function wranglerCli(rootDir: string, configPath: string): string {
  const configDir = path.dirname(configPath);
  const candidates = [
    path.join(configDir, "node_modules", "wrangler", "bin", "wrangler.js"),
    path.join(rootDir, "node_modules", "wrangler", "bin", "wrangler.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "Cannot resolve local Wrangler CLI (node_modules/wrangler/bin/wrangler.js)",
  );
}

export function migrationArgs(
  options: CommonOptions,
  configPath: string,
): string[] {
  const mode = migrationMode(options.target, options.dryRun);
  if (mode === "none") return [];

  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    configPath,
    options.envName,
  );
  const databaseTarget = resolveD1DatabaseTarget(
    configPath,
    options.envName,
    options.database,
  );
  const args = [
    wranglerCli(ROOT_DIR, configPath),
    "d1",
    "migrations",
    "apply",
    databaseTarget,
    "--config",
    configPath,
    mode === "remote" ? "--remote" : "--local",
  ];

  if (effectiveEnvName) {
    args.push("--env", effectiveEnvName);
  }

  return args;
}

function resolveConfigOverrides(
  configPath: string,
  envName: string | undefined,
): ReturnType<typeof applyWranglerEnvOverrides> | undefined {
  if (!fs.existsSync(configPath)) {
    return undefined;
  }

  const overrideResult = applyWranglerEnvOverrides(
    fs.readFileSync(configPath, "utf8"),
    process.env,
    envName,
  );
  if (
    overrideResult.applied.length > 0 &&
    path.extname(configPath).toLowerCase() !== ".toml"
  ) {
    throw new Error(
      `Cannot apply TOML Wrangler environment overrides (${overrideResult.applied.join(", ")}) to non-TOML config ${configPath}. Use a .toml source config (e.g. wrangler.toml) or unset the override environment variables.`,
    );
  }
  return overrideResult;
}

export async function withAdjacentTempPrecheckConfig<T>(
  originalConfigDir: string,
  content: string,
  callback: (tempConfigPath: string) => Promise<T>,
  options?: {
    fileName?: string;
    fsOps?: Pick<typeof fs, "closeSync" | "openSync" | "rmSync" | "writeSync">;
  },
): Promise<T> {
  const fsOps = options?.fsOps ?? fs;
  const tempConfigPath = path.join(
    originalConfigDir,
    options?.fileName ??
      `.insightflare-precheck-${process.pid}-${randomBytes(12).toString("hex")}.toml`,
  );

  // Acquire exclusive ownership before entering the cleanup scope so EEXIST
  // (or any open failure) never removes an unrelated pre-existing file.
  let fd: number | undefined = fsOps.openSync(tempConfigPath, "wx", 0o600);
  let primaryFailed = false;
  try {
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      const written = fsOps.writeSync(
        fd,
        buffer,
        offset,
        buffer.length - offset,
      );
      if (written <= 0) {
        throw new Error(
          `Failed to write temporary precheck config: ${tempConfigPath}`,
        );
      }
      offset += written;
    }

    const openedFd = fd;
    fd = undefined;
    fsOps.closeSync(openedFd);

    return await callback(tempConfigPath);
  } catch (error) {
    primaryFailed = true;
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Ensure unlink still runs even if closing the failed descriptor throws.
      }
    }
    if (primaryFailed) {
      try {
        fsOps.rmSync(tempConfigPath, { force: true });
      } catch {
        // Preserve the primary failure rather than masking it with cleanup failure.
      }
    } else {
      fsOps.rmSync(tempConfigPath, { force: true });
    }
  }
}

async function runPrecheck(
  runtime: PrebuildRuntime,
  options: CommonOptions,
  devVarsOptions?: {
    configPath?: string;
    envName?: string;
    overrideResult?: ReturnType<typeof applyWranglerEnvOverrides>;
  },
): Promise<void> {
  if (!shouldPrecheck(options.target)) {
    runtime.rlog.info("Precheck skipped for this target.");
    return;
  }

  if (options.target !== "local" || !devVarsOptions?.configPath) {
    await checkEnvironmentVariables({
      runtimeSecretsAvailable: runtimeSecretsAvailable(options.target),
      strict: true,
    });
    return;
  }

  const originalConfigPath = devVarsOptions.configPath;
  const originalConfigDir = path.dirname(originalConfigPath);
  const overrideResult = devVarsOptions.overrideResult;

  if (overrideResult && overrideResult.applied.length > 0) {
    await withAdjacentTempPrecheckConfig(
      originalConfigDir,
      overrideResult.content,
      (tempConfigPath) =>
        checkEnvironmentVariables({
          configLabel: originalConfigPath,
          configPath: tempConfigPath,
          devVarsDir: originalConfigDir,
          envName: devVarsOptions.envName,
          runtimeSecretsAvailable: runtimeSecretsAvailable(options.target),
          strict: true,
        }),
    );
    return;
  }

  await checkEnvironmentVariables({
    configPath: originalConfigPath,
    devVarsDir: originalConfigDir,
    envName: devVarsOptions.envName,
    runtimeSecretsAvailable: runtimeSecretsAvailable(options.target),
    strict: true,
  });
}

function validateEffectiveTaskRunnerBinding(
  configPath: string,
  options: CommonOptions,
  overrideResult?: ReturnType<typeof applyWranglerEnvOverrides>,
): void {
  if (options.target === "demo" || !fs.existsSync(configPath)) {
    return;
  }

  const resolvedOverrides =
    overrideResult ??
    applyWranglerEnvOverrides(
      fs.readFileSync(configPath, "utf8"),
      process.env,
      options.envName,
    );

  if (resolvedOverrides.applied.length === 0) {
    validateTaskRunnerBinding(configPath, {
      envName: options.envName,
      target: options.target,
    });
    return;
  }

  if (path.extname(configPath).toLowerCase() !== ".toml") {
    throw new Error(
      `Cannot apply TOML Wrangler environment overrides (${resolvedOverrides.applied.join(", ")}) to non-TOML config ${configPath}. Use a .toml source config (e.g. wrangler.toml) or unset the override environment variables.`,
    );
  }

  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "insightflare-wrangler-validate-"),
  );
  try {
    const tempConfigPath = path.join(tempDir, path.basename(configPath));
    fs.writeFileSync(tempConfigPath, resolvedOverrides.content);
    validateTaskRunnerBinding(tempConfigPath, {
      configLabel: configPath,
      envName: options.envName,
      target: options.target,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function applyConfigOverrides(
  runtime: PrebuildRuntime,
  options: CommonOptions,
): Promise<string> {
  const configPath = resolveConfigPath(options.config);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Missing wrangler config: ${configPath}`);
  }

  validateEffectiveWranglerEnv(configPath, options.envName);

  const originalContent = fs.readFileSync(configPath, "utf8");
  const overrideResult = applyWranglerEnvOverrides(
    originalContent,
    process.env,
    options.envName,
  );
  if (
    overrideResult.applied.length > 0 &&
    path.extname(configPath).toLowerCase() !== ".toml"
  ) {
    throw new Error(
      `Cannot apply TOML Wrangler environment overrides (${overrideResult.applied.join(", ")}) to non-TOML config ${configPath}. Use a .toml source config (e.g. wrangler.toml) or unset the override environment variables.`,
    );
  }

  validateEffectiveTaskRunnerBinding(configPath, options, overrideResult);

  if (overrideResult.applied.length > 0) {
    fs.writeFileSync(configPath, overrideResult.content);
    runtime.rlog.success(
      `Applied Wrangler config overrides: ${overrideResult.applied.join(", ")}`,
    );
  }

  return configPath;
}

async function runMigration(
  runtime: PrebuildRuntime,
  options: CommonOptions,
  configPath: string,
): Promise<void> {
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    configPath,
    options.envName,
  );
  const args = migrationArgs(options, configPath);
  if (args.length === 0) {
    runtime.rlog.info(
      options.dryRun
        ? "D1 migration skipped for dry run."
        : "D1 migration skipped for this target.",
    );
    return;
  }

  await runtime.runCommand(
    process.execPath,
    args,
    targetEnv(options.target, { envName: effectiveEnvName, syncEnv: true }),
  );
  runtime.rlog.success(
    `D1 migrations applied (${migrationMode(options.target, options.dryRun)})`,
  );
}

async function buildTrackerSdk(
  runtime: PrebuildRuntime,
  options: CommonOptions,
): Promise<void> {
  if (options.skipSdk) {
    runtime.rlog.info("Tracker SDK build skipped.");
    return;
  }

  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
      path.join(ROOT_DIR, "packages", "sdk-browser", "build.ts"),
    ],
    targetEnv(options.target),
  );
}

async function writeBuildMeta(options: CommonOptions): Promise<void> {
  const cacheDir = path.join(ROOT_DIR, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, "build-meta.json"),
    JSON.stringify(
      {
        finishedAt: Date.now(),
        migrationMode: migrationMode(options.target, options.dryRun),
        target: options.target,
      },
      null,
      2,
    ),
  );
}

async function main(runtime: PrebuildRuntime): Promise<void> {
  const options = parseCommonOptions(process.argv.slice(2));
  const startedAt = Date.now();
  const stages = [];

  runtime.logHeader(options);
  runtime.assertEnvironment(options);
  const initialConfigPath = resolveConfigPath(options.config);
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    initialConfigPath,
    options.envName,
  );
  const initialOverrides =
    options.target === "demo"
      ? undefined
      : resolveConfigOverrides(initialConfigPath, options.envName);
  validateEffectiveTaskRunnerBinding(
    initialConfigPath,
    options,
    initialOverrides,
  );

  stages.push(
    await runtime.runStage(1, 4, "Checking environment", () =>
      runPrecheck(runtime, options, {
        configPath: options.target === "local" ? initialConfigPath : undefined,
        envName: options.target === "local" ? effectiveEnvName : undefined,
        overrideResult:
          options.target === "local" ? initialOverrides : undefined,
      }),
    ),
  );
  let configPath = "";
  stages.push(
    await runtime.runStage(2, 4, "Preparing Wrangler config", async () => {
      configPath = await applyConfigOverrides(runtime, options);
    }),
  );
  stages.push(
    await runtime.runStage(3, 4, "Applying D1 migrations", () =>
      runMigration(runtime, options, configPath),
    ),
  );
  stages.push(
    await runtime.runStage(4, 4, "Building tracker SDK", () =>
      buildTrackerSdk(runtime, options),
    ),
  );
  await writeBuildMeta(options);

  runtime.logSummary(stages, startedAt);
  runtime.rlog.success("InsightFlare prebuild completed successfully.");
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("prebuild", "Prebuild");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare prebuild failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

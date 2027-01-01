#!/usr/bin/env tsx

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  type CommonOptions,
  createRuntime,
  localCli,
  parseCommonOptions,
  readOption,
  resolveConfigPath,
  resolveD1CreateName,
  type StageResult,
  targetEnv,
  validateEffectiveWranglerEnv,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";

type OpsRuntime = ReturnType<typeof createRuntime>;

export type OpsAction = "d1:create" | "secret" | "tail";

export interface OpsOptions extends CommonOptions {
  action: OpsAction;
  name?: string;
}

const SECRET_NAMES = new Set([
  "MAIN_SECRET",
  "DAILY_SALT_SECRET",
  "BOOTSTRAP_ADMIN_PASSWORD",
]);

function parseAction(value: string | undefined): OpsAction {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (
    normalized === "d1:create" ||
    normalized === "secret" ||
    normalized === "tail"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported ops action: ${value}`);
}

const OPS_DRY_RUN_UNSUPPORTED_ERROR =
  "Operations commands do not support dry-run; no operations command was executed.";

function hasDryRunFlag(argv: string[]): boolean {
  return argv.some(
    (arg) => arg === "--dry-run" || arg.startsWith("--dry-run="),
  );
}

export function parseOpsOptions(argv: string[]): OpsOptions {
  if (hasDryRunFlag(argv)) {
    throw new Error(OPS_DRY_RUN_UNSUPPORTED_ERROR);
  }
  return {
    ...parseCommonOptions(argv),
    action: parseAction(readOption(argv, "action")),
    name: readOption(argv, "name"),
  };
}

export function isInteractiveAction(action: OpsAction): boolean {
  return action === "secret" || action === "tail";
}

export function isReadOnlyAction(action: OpsAction): boolean {
  return action === "tail";
}

export function wranglerArgs(
  options: OpsOptions,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    resolveConfigPath(options.config),
    options.envName,
  );
  if (options.action === "tail") {
    const args = ["tail", "--config", options.config];
    if (effectiveEnvName) args.push("--env", effectiveEnvName);
    return args;
  }

  if (options.action === "d1:create") {
    const databaseName = resolveD1CreateName({
      configPath: resolveConfigPath(options.config),
      env,
      envName: options.envName,
      explicitDatabase: options.database,
      explicitName: options.name,
    });
    return ["d1", "create", databaseName, "--config", options.config];
  }

  const secretName = options.name || "";
  if (!SECRET_NAMES.has(secretName)) {
    throw new Error(`Unsupported secret name: ${secretName}`);
  }
  const args = ["secret", "put", secretName, "--config", options.config];
  if (effectiveEnvName) args.push("--env", effectiveEnvName);
  return args;
}

export async function runOpsAction(
  runtime: OpsRuntime,
  options: OpsOptions,
): Promise<void> {
  if (options.dryRun) {
    throw new Error(OPS_DRY_RUN_UNSUPPORTED_ERROR);
  }
  if (options.target !== "cf") {
    throw new Error("ops commands only support target=cf.");
  }
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    resolveConfigPath(options.config),
    options.envName,
  );
  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "wrangler", "bin/wrangler.js"),
      ...wranglerArgs(options),
    ],
    targetEnv(options.target, { envName: effectiveEnvName, syncEnv: true }),
    ROOT_DIR,
    undefined,
    { interactive: isInteractiveAction(options.action) },
  );
}

async function main(runtime: OpsRuntime): Promise<void> {
  const options = parseOpsOptions(process.argv.slice(2));
  const startedAt = Date.now();
  const stages: StageResult[] = [];

  runtime.logHeader(options);
  runtime.rlog.info(`Action: ${options.action}`);
  if (options.name) runtime.rlog.info(`Name: ${options.name}`);
  runtime.assertEnvironment(options, {
    readOnly: isReadOnlyAction(options.action),
  });

  stages.push(
    await runtime.runStage(1, 1, "Running operations command", () =>
      runOpsAction(runtime, options),
    ),
  );
  runtime.logSummary(stages, startedAt);
  runtime.rlog.success(
    "InsightFlare operations command completed successfully.",
  );
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("ops", "Operations");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare operations command failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

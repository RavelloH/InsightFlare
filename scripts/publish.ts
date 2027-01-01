#!/usr/bin/env tsx

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { canonicalOrigin } from "../src/lib/instance-origin";
import {
  assertBuildConfigAllowed,
  type CommonOptions,
  createRuntime,
  localCli,
  parseCommonOptions,
  readOption,
  resolveConfigPath,
  type StageResult,
  targetEnv,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";

type PublishRuntime = ReturnType<typeof createRuntime>;

export function buildArgs(options: CommonOptions): string[] {
  const args = [
    localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
    path.join(ROOT_DIR, "scripts", "build.ts"),
    "--target",
    options.target,
    "--config",
    options.config,
  ];
  if (options.database) {
    args.push("--database", options.database);
  }
  if (options.envName) {
    args.push("--env", options.envName);
  }
  if (options.dryRun) {
    args.push("--dry-run");
  }
  if (options.allowRemote) {
    args.push("--allow-remote");
  }
  if (options.skipPrebuild) {
    args.push("--skip-prebuild");
  }
  if (options.skipSdk) {
    args.push("--skip-sdk");
  }
  return args;
}

export function deployArgs(
  options: CommonOptions,
  argv: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = [
    localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
    path.join(ROOT_DIR, "scripts", "deploy.ts"),
    "--target",
    options.target,
  ];
  const explicitConfig =
    readOption(argv, "config") ?? env.INSIGHTFLARE_WRANGLER_CONFIG;
  if (explicitConfig !== undefined) {
    args.push("--config", explicitConfig);
  }
  const explicitDatabase =
    options.database ??
    readOption(argv, "database") ??
    env.INSIGHTFLARE_D1_DATABASE;
  if (explicitDatabase !== undefined) {
    args.push("--database", explicitDatabase);
  }
  const publicOrigin = readOption(argv, "public-origin");
  if (publicOrigin !== undefined) {
    args.push("--public-origin", publicOrigin);
  }
  if (options.envName) {
    args.push("--env", options.envName);
  }
  if (options.dryRun) {
    args.push("--dry-run");
  }
  if (options.allowRemote) {
    args.push("--allow-remote");
  }
  return args;
}

async function runBuild(
  runtime: PublishRuntime,
  options: CommonOptions,
): Promise<void> {
  await runtime.runCommand(
    process.execPath,
    buildArgs(options),
    targetEnv(options.target, { envName: options.envName, syncEnv: true }),
  );
}

async function runDeploy(
  runtime: PublishRuntime,
  options: CommonOptions,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await runtime.runCommand(
    process.execPath,
    deployArgs(options, argv, env),
    targetEnv(options.target, { envName: options.envName, syncEnv: true }),
  );
}

export async function publishWorker(
  argv: string[],
  runtime: PublishRuntime,
  env: NodeJS.ProcessEnv = process.env,
  root = ROOT_DIR,
): Promise<void> {
  const options = parseCommonOptions(argv, env);
  const startedAt = Date.now();
  const stages: StageResult[] = [];

  if (options.target === "local") {
    throw new Error("publish does not support target=local.");
  }

  const publicOriginFlags = argv.filter(
    (arg) => arg === "--public-origin" || arg.startsWith("--public-origin="),
  );
  const publicOrigin = readOption(argv, "public-origin");
  if (
    publicOriginFlags.length > 1 ||
    (publicOriginFlags.length > 0 &&
      (!publicOrigin?.trim() || publicOrigin.startsWith("--")))
  ) {
    throw new Error("Expected a single value for --public-origin");
  }
  if (publicOrigin !== undefined && !canonicalOrigin(publicOrigin)) {
    throw new Error(
      "Expected --public-origin https://hostname without a trailing slash",
    );
  }

  runtime.logHeader(options);
  runtime.assertEnvironment(options);
  assertBuildConfigAllowed(
    resolveConfigPath(options.config, root),
    options.envName,
    root,
  );
  stages.push(
    await runtime.runStage(1, 2, "Building release artifacts", () =>
      runBuild(runtime, options),
    ),
  );
  stages.push(
    await runtime.runStage(2, 2, "Publishing Worker", () =>
      runDeploy(runtime, options, argv, env),
    ),
  );
  runtime.logSummary(stages, startedAt);
  runtime.rlog.success("InsightFlare publish completed successfully.");
}

async function main(runtime: PublishRuntime): Promise<void> {
  await publishWorker(process.argv.slice(2), runtime);
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("publish", "Publish");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare publish failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

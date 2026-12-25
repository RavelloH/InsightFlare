#!/usr/bin/env tsx

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { experimental_readRawConfig } from "wrangler";

import { canonicalOrigin } from "../src/lib/instance-origin";
import {
  type CommonOptions,
  createRuntime,
  localCli,
  parseCommonOptions,
  readOption,
  type StageResult,
  targetEnv,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";
import {
  applyAnalyticsEngineDisabledFallback,
  deploymentOrigin,
  isAnalyticsEngineNotEnabledError,
} from "./wrangler-env-overrides";

function deployArgs(options: CommonOptions, configPath: string): string[] {
  const args = ["deploy", "--config", configPath];
  if (options.envName) {
    args.push("--env", options.envName);
  }
  if (options.dryRun) {
    args.push("--dry-run");
  }
  // Cloudflare's Vite output is already bundled and minified. Passing
  // --minify with its generated no_bundle JSON config only emits a warning.
  if (path.extname(configPath).toLowerCase() !== ".json") {
    args.push("--minify");
  }
  return args;
}

function deployLogText(runtime: DeploymentRuntime, error: unknown): string {
  const log = fs.existsSync(runtime.logFilePath)
    ? fs.readFileSync(runtime.logFilePath, "utf8")
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return `${message}\n${log}`;
}

function analyticsEngineDisabledConfigPath(configPath: string): string {
  const parsed = path.parse(configPath);
  return path.join(parsed.dir, `${parsed.name}.ae-disabled${parsed.ext}`);
}

function writeAnalyticsEngineDisabledConfig(
  runtime: DeploymentRuntime,
  configPath: string,
  envName: string | undefined,
): string {
  const fallbackPath = analyticsEngineDisabledConfigPath(configPath);
  const source = fs.readFileSync(configPath, "utf8");
  if ([".json", ".jsonc"].includes(path.extname(configPath).toLowerCase())) {
    const { rawConfig: parsed } = experimental_readRawConfig({
      config: configPath,
    });
    const selected = envName ? parsed.env?.[envName] : parsed;
    if (!selected)
      throw Error(
        "No matching Wrangler environment for Analytics Engine fallback",
      );
    delete selected.analytics_engine_datasets;
    selected.vars = {
      ...selected.vars,
      INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED: "1",
    };
    fs.writeFileSync(fallbackPath, `${JSON.stringify(parsed, null, 2)}\n`);
    runtime.rlog.info(
      `Analytics Engine disabled fallback config: ${fallbackPath}`,
    );
    return fallbackPath;
  }
  const result = applyAnalyticsEngineDisabledFallback(source, envName);
  fs.writeFileSync(fallbackPath, result.content);
  runtime.rlog.info(
    `Analytics Engine disabled fallback config: ${fallbackPath}`,
  );
  if (result.applied.length > 0) {
    runtime.rlog.info(`Fallback config changes: ${result.applied.join(", ")}`);
  }
  return fallbackPath;
}

type DeploymentRuntime = {
  runCommand: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<void>;
  logFilePath: string;
  rlog: { info: (message: string) => void };
};

function seedTarget(
  configPath: string,
  options: CommonOptions,
  origin: string | undefined,
  requestedDatabase: string | undefined,
) {
  if (options.dryRun || (!origin && options.target !== "cf")) return;
  const { rawConfig, redirected } = experimental_readRawConfig({
    config: configPath,
  });
  const publicOrigin = origin ?? deploymentOrigin(rawConfig, options.envName);
  if (!publicOrigin) return;
  if (redirected)
    throw Error("Refusing to initialize a redirected Wrangler configuration");
  const env = options.envName ? rawConfig.env?.[options.envName] : rawConfig;
  const databases: Array<{
    binding: string;
    database_name?: string;
    database_id?: string;
  }> = env?.d1_databases ?? [];
  // Wrangler d1 execute accepts either a binding or a database name. Reject
  // an alias collision instead of relying on declaration order or name lookup.
  const matches = databases.filter(
    (d) => d.binding === "DB" || d.database_name === "DB",
  );
  const db = matches[0];
  if (
    matches.length !== 1 ||
    db?.binding !== "DB" ||
    typeof db.database_id !== "string" ||
    !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
      db.database_id,
    )
  )
    throw Error(
      "Cannot identify a unique Worker DB binding and database_id for instance initialization",
    );
  if (
    requestedDatabase !== undefined &&
    (![db.binding, db.database_name, db.database_id].includes(
      requestedDatabase,
    ) ||
      databases.some(
        (other) =>
          other !== db &&
          (other.binding === requestedDatabase ||
            other.database_name === requestedDatabase),
      ))
  )
    throw Error(
      "Requested database does not match the deployed Worker DB binding",
    );
  return {
    publicOrigin,
    databaseId: db.database_id,
    account: env?.account_id ?? rawConfig.account_id,
  };
}

interface ResolvedDeployEnv {
  effectiveEnvName: string | undefined;
  flattenedGeneratedEnv: boolean;
}

function resolveEffectiveEnvName(
  configPath: string,
  rawConfig: {
    definedEnvironments?: unknown;
    env?: Record<string, unknown>;
    no_bundle?: unknown;
    targetEnvironment?: unknown;
    topLevelName?: unknown;
  },
  envName: string | undefined,
): ResolvedDeployEnv {
  const hasFlattenedArtifactMetadata =
    rawConfig.targetEnvironment !== undefined ||
    rawConfig.definedEnvironments !== undefined ||
    rawConfig.topLevelName !== undefined;
  if (
    hasFlattenedArtifactMetadata &&
    rawConfig.env &&
    Object.keys(rawConfig.env).length > 0
  ) {
    throw Error(
      `Generated Wrangler config ${configPath} cannot contain both flattened artifact metadata and env sections.`,
    );
  }
  const isFlattenedGeneratedArtifact =
    hasFlattenedArtifactMetadata ||
    (!rawConfig.env && rawConfig.no_bundle === true);
  if (isFlattenedGeneratedArtifact) {
    if (
      rawConfig.targetEnvironment !== undefined &&
      (typeof rawConfig.targetEnvironment !== "string" ||
        !rawConfig.targetEnvironment.trim())
    ) {
      throw Error(
        `Generated Wrangler config ${configPath} has an invalid targetEnvironment metadata value.`,
      );
    }
    const artifactTargetEnv =
      typeof rawConfig.targetEnvironment === "string"
        ? rawConfig.targetEnvironment.trim()
        : undefined;
    if (envName !== artifactTargetEnv) {
      if (artifactTargetEnv === undefined && envName !== undefined) {
        throw Error(
          `Generated Wrangler config ${configPath} was built for the default environment (targetEnvironment is unset), not "${envName}". Rebuild with --env ${envName} (or CLOUDFLARE_ENV=${envName}) before deploying.`,
        );
      }
      if (artifactTargetEnv !== undefined && envName === undefined) {
        throw Error(
          `Generated Wrangler config ${configPath} was built for environment "${artifactTargetEnv}", not the default environment. Rebuild without --env / CLOUDFLARE_ENV, or pass --env ${artifactTargetEnv}.`,
        );
      }
      throw Error(
        `Generated Wrangler config ${configPath} was built for environment "${artifactTargetEnv}", not "${envName}". Rebuild with --env ${envName} (or CLOUDFLARE_ENV=${envName}) before deploying.`,
      );
    }
    return {
      effectiveEnvName: undefined,
      flattenedGeneratedEnv: envName !== undefined,
    };
  }
  if (envName && rawConfig.env && Object.hasOwn(rawConfig.env, envName)) {
    return { effectiveEnvName: envName, flattenedGeneratedEnv: false };
  }
  return { effectiveEnvName: envName, flattenedGeneratedEnv: false };
}

export async function deployWorker(
  argv: string[],
  runtime: DeploymentRuntime,
  root = ROOT_DIR,
) {
  for (const name of ["config", "database", "env", "public-origin"]) {
    const flags = argv.filter(
      (arg) => arg === "--" + name || arg.startsWith("--" + name + "="),
    );
    const value = readOption(argv, name);
    const invalidValue =
      name === "env"
        ? value === undefined || value.startsWith("--")
        : !value?.trim() || value.startsWith("--");
    if (flags.length > 1 || (flags.length && invalidValue))
      throw Error("Expected a single value for --" + name);
  }
  if (argv.some((arg) => arg.startsWith("--dry-run=")))
    throw Error("Use --dry-run without a value");
  if (argv.some((arg) => arg.startsWith("--allow-remote=")))
    throw Error("Use --allow-remote without a value");
  const options = parseCommonOptions(argv);
  if (options.target === "local")
    throw Error(
      "deploy does not support target=local; use publish for releases.",
    );
  const generated = path.join(root, "dist", "server", "wrangler.json");
  const explicitConfig =
    readOption(argv, "config") ?? process.env.INSIGHTFLARE_WRANGLER_CONFIG;
  let configPath =
    explicitConfig === undefined && fs.existsSync(generated)
      ? generated
      : path.resolve(root, options.config);
  let resolvedEnv: ResolvedDeployEnv = {
    effectiveEnvName: options.envName,
    flattenedGeneratedEnv: false,
  };
  if (fs.existsSync(configPath)) {
    const { rawConfig } = experimental_readRawConfig({
      config: configPath,
    });
    resolvedEnv = resolveEffectiveEnvName(
      configPath,
      rawConfig as {
        definedEnvironments?: unknown;
        env?: Record<string, unknown>;
        no_bundle?: unknown;
        targetEnvironment?: unknown;
        topLevelName?: unknown;
      },
      options.envName,
    );
  }
  const effectiveOptions: CommonOptions = {
    ...options,
    envName: resolvedEnv.effectiveEnvName,
  };
  const origin = readOption(argv, "public-origin");
  if (origin !== undefined && !canonicalOrigin(origin))
    throw Error(
      "Expected --public-origin https://hostname without a trailing slash",
    );
  const requestedDatabase =
    readOption(argv, "database") ?? process.env.INSIGHTFLARE_D1_DATABASE;
  const resolveSeed = () =>
    seedTarget(configPath, effectiveOptions, origin, requestedDatabase);
  const seed = resolveSeed();
  const assertUnchanged = () => {
    if (seed && JSON.stringify(resolveSeed()) !== JSON.stringify(seed))
      throw Error(
        "Worker DB or origin changed during deployment. Refusing instance initialization.",
      );
  };
  const run = (args: string[]) => {
    const childEnv = targetEnv(effectiveOptions.target, {
      envName: effectiveOptions.envName,
      syncEnv: true,
    });
    return runtime.runCommand(
      process.execPath,
      [localCli(ROOT_DIR, "wrangler", "bin/wrangler.js"), ...args],
      childEnv,
    );
  };
  try {
    await run(deployArgs(effectiveOptions, configPath));
  } catch (error) {
    if (!isAnalyticsEngineNotEnabledError(deployLogText(runtime, error)))
      throw error;
    runtime.rlog.info(
      "Analytics Engine is not enabled for this account; retrying without the binding.",
    );
    configPath = writeAnalyticsEngineDisabledConfig(
      runtime,
      configPath,
      effectiveOptions.envName,
    );
    assertUnchanged();
    await run(deployArgs(effectiveOptions, configPath));
  }
  if (!seed) {
    if (!effectiveOptions.dryRun && effectiveOptions.target === "cf")
      runtime.rlog.info(
        "No unique custom domain detected. For an unconfigured instance, confirm the public address once in System Settings as an administrator.",
      );
    return;
  }
  assertUnchanged();
  const { publicOrigin } = seed;
  const config = Buffer.from(
    JSON.stringify({
      publicOrigin,
      epoch: randomUUID(),
      updatedBy: "deploy",
    }),
  ).toString("hex");
  const sql =
    "INSERT INTO configs(config_key,value_json) VALUES('instance',CAST(X'" +
    config +
    "' AS TEXT)) ON CONFLICT(config_key) DO NOTHING";
  await run([
    "d1",
    "execute",
    "DB",
    "--config",
    configPath,
    ...(effectiveOptions.envName ? ["--env", effectiveOptions.envName] : []),
    "--remote",
    "--command",
    sql,
  ]);
}

async function main(runtime: ReturnType<typeof createRuntime>): Promise<void> {
  const argv = process.argv.slice(2);
  const options = parseCommonOptions(argv);
  const startedAt = Date.now();
  const stages: StageResult[] = [];
  runtime.logHeader(options);
  runtime.assertEnvironment(options);
  stages.push(
    await runtime.runStage(1, 1, "Deploying Worker", () =>
      deployWorker(argv, runtime),
    ),
  );
  runtime.logSummary(stages, startedAt);
  runtime.rlog.success("InsightFlare deploy completed successfully.");
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("deploy", "Deploy");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.error("InsightFlare deploy failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

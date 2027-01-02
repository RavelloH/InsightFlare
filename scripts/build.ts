#!/usr/bin/env tsx

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { type Locale, SUPPORTED_LOCALES } from "../src/lib/i18n/config";
import {
  assertBuildConfigAllowed,
  assertGeneratedArtifactMatchesSourceConfig,
  clearFailedBuildMarker,
  type CommonOptions,
  createRuntime,
  generatedArtifactProvenancePath,
  hasFlag,
  localCli,
  parseCommonOptions,
  resolveConfigPath,
  resolveViteBuildMode,
  type StageResult,
  targetEnv,
  validateEffectiveWranglerEnv,
  writeFailedBuildMarker,
  writeGeneratedArtifactProvenance,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";

function folderSize(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let size = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      size += folderSize(entryPath);
    } else if (entry.isFile()) {
      size += fs.statSync(entryPath).size;
    }
  }
  return size;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(2)} ${units[index]}`;
}

export function prebuildArgs(options: CommonOptions): string[] {
  const args = [
    localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
    path.join(ROOT_DIR, "scripts", "prebuild.ts"),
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
  if (options.skipSdk) {
    args.push("--skip-sdk");
  }
  return args;
}

type BuildRuntime = ReturnType<typeof createRuntime>;

async function verifySkillsManifest(
  runtime: BuildRuntime,
  options: CommonOptions,
): Promise<void> {
  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
      path.join(ROOT_DIR, "scripts", "check-skills.ts"),
    ],
    targetEnv(options.target),
    ROOT_DIR,
    "verify generated skills manifest",
  );
}

async function buildPackages(
  runtime: BuildRuntime,
  options: CommonOptions,
): Promise<void> {
  const packageRoot = path.join(ROOT_DIR, "packages");

  await runtime.runCommand(
    process.execPath,
    ["build.mjs"],
    targetEnv(options.target),
    path.join(packageRoot, "ui"),
    "node packages/ui/build.mjs",
  );
  await runtime.runCommand(
    process.execPath,
    ["build.mjs"],
    targetEnv(options.target),
    path.join(packageRoot, "product-ui"),
    "node packages/product-ui/build.mjs",
  );
}

async function runPrebuild(
  runtime: BuildRuntime,
  options: CommonOptions,
): Promise<void> {
  if (options.skipPrebuild) {
    runtime.rlog.info("Prebuild skipped.");
    return;
  }
  await runtime.runCommand(
    process.execPath,
    prebuildArgs(options),
    targetEnv(options.target, { envName: options.envName, syncEnv: true }),
  );
}

export function verifyClientLocaleChunks(
  clientAssetsDir = path.join(ROOT_DIR, "dist", "client", "assets"),
): Record<Locale, string> {
  if (!fs.existsSync(clientAssetsDir)) {
    throw new Error(
      `Client build assets directory is missing: ${clientAssetsDir}`,
    );
  }

  const jsFiles = fs
    .readdirSync(clientAssetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => entry.name)
    .sort();

  const matched = {} as Record<Locale, string>;
  const missing: Locale[] = [];

  for (const locale of SUPPORTED_LOCALES) {
    const prefix = `locale-${locale}-`;
    const longerLocalePrefixes = SUPPORTED_LOCALES.filter(
      (other) => other !== locale && other.startsWith(`${locale}-`),
    ).map((other) => `locale-${other}-`);

    const chunk = jsFiles.find(
      (name) =>
        name.startsWith(prefix) &&
        !longerLocalePrefixes.some((longer) => name.startsWith(longer)),
    );

    if (chunk) {
      matched[locale] = chunk;
    } else {
      missing.push(locale);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing per-locale client chunks in ${clientAssetsDir} for: ${missing.join(", ")}. Ensure runtime code loads translations via @/lib/i18n/runtime-messages instead of @/lib/i18n/messages.`,
    );
  }

  return matched;
}

async function runViteBuild(
  runtime: BuildRuntime,
  options: CommonOptions,
  root = ROOT_DIR,
): Promise<void> {
  const mode = resolveViteBuildMode(options.target);
  const resolvedSourceConfig = resolveConfigPath(options.config, root);
  const generatedArtifact = path.join(root, "dist", "server", "wrangler.json");
  try {
    fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
    await runtime.runCommand(
      process.execPath,
      [
        localCli(ROOT_DIR, "vite", path.join("bin", "vite.js")),
        "build",
        "--mode",
        mode,
      ],
      {
        ...targetEnv(options.target, {
          envName: options.envName,
          syncEnv: true,
        }),
        CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: resolvedSourceConfig,
      },
      root,
      `vite build --mode ${mode}`,
    );
    await runtime.runCommand(
      process.execPath,
      [
        localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
        path.join(ROOT_DIR, "scripts", "prune-server-output.ts"),
      ],
      targetEnv(options.target),
      root,
      "prune unreachable server modules",
    );
    const localeChunks = verifyClientLocaleChunks(
      path.join(root, "dist", "client", "assets"),
    );
    runtime.rlog.info(
      `Verified per-locale client chunks: ${Object.values(localeChunks).join(", ")}`,
    );
    if (
      !fs.existsSync(generatedArtifact) ||
      !fs.statSync(generatedArtifact).isFile()
    ) {
      throw new Error(
        `Expected generated Wrangler config at ${generatedArtifact}, but it was not produced by Vite build.`,
      );
    }
    if (
      !fs.existsSync(resolvedSourceConfig) ||
      !fs.statSync(resolvedSourceConfig).isFile()
    ) {
      throw new Error(
        `Source Wrangler config not found at ${resolvedSourceConfig}; cannot write build provenance for ${generatedArtifact}.`,
      );
    }
    const generatedEnv = validateEffectiveWranglerEnv(
      generatedArtifact,
      options.envName,
    );
    if (!generatedEnv.isFlattenedArtifact) {
      throw new Error(
        `Generated Wrangler config ${generatedArtifact} is not a flattened build artifact.`,
      );
    }
    writeGeneratedArtifactProvenance({
      artifactPath: generatedArtifact,
      envName: options.envName,
      sourceConfigPath: resolvedSourceConfig,
      target: options.target,
    });
    assertGeneratedArtifactMatchesSourceConfig({
      artifactPath: generatedArtifact,
      envName: options.envName,
      requireProvenance: true,
      sourceConfigPath: resolvedSourceConfig,
      target: options.target,
    });
    clearFailedBuildMarker(root);
  } catch (error) {
    const cleanupTargets = [
      generatedArtifact,
      generatedArtifactProvenancePath(generatedArtifact),
    ];
    for (const targetPath of cleanupTargets) {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch (cleanupError) {
        const detail =
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError);
        runtime.rlog.warn(
          `Failed to clean up build artifact ${targetPath} after build failure: ${detail}`,
        );
      }
    }
    throw error;
  }
}

export async function buildWorker(
  argv: string[],
  runtime: BuildRuntime,
  env: NodeJS.ProcessEnv = process.env,
  root = ROOT_DIR,
): Promise<void> {
  const options = parseCommonOptions(argv, env);
  const skipPackages = hasFlag(argv, "skip-packages");
  const startedAt = Date.now();
  const stages: StageResult[] = [];
  const resolvedSourceConfig = resolveConfigPath(options.config, root);

  runtime.logHeader(options);
  runtime.assertEnvironment(options);
  assertBuildConfigAllowed(resolvedSourceConfig, options.envName, root);

  // Persist an in-progress marker outside dist/ after target/config validation
  // and before the first build stage. Fail closed if the marker cannot be created.
  writeFailedBuildMarker({
    envName: options.envName,
    reason: "build did not complete",
    rootDir: root,
    sourceConfigPath: resolvedSourceConfig,
    status: "in-progress",
    target: options.target,
  });

  try {
    stages.push(
      await runtime.runStage(1, 4, "Verifying skills manifest", () =>
        verifySkillsManifest(runtime, options),
      ),
    );
    stages.push(
      await runtime.runStage(2, 4, "Building UI packages", async () => {
        if (skipPackages) {
          runtime.rlog.info("Reusing UI packages built earlier in this check.");
          return;
        }
        await buildPackages(runtime, options);
      }),
    );
    stages.push(
      await runtime.runStage(3, 4, "Preparing build inputs", () =>
        runPrebuild(runtime, options),
      ),
    );
    stages.push(
      await runtime.runStage(4, 4, "Building Cloudflare worker", () =>
        runViteBuild(runtime, options, root),
      ),
    );
  } catch (error) {
    try {
      writeFailedBuildMarker({
        envName: options.envName,
        reason: error instanceof Error ? error.message : String(error),
        rootDir: root,
        sourceConfigPath: resolvedSourceConfig,
        status: "failed",
        target: options.target,
      });
    } catch (markerError) {
      const detail =
        markerError instanceof Error
          ? markerError.message
          : String(markerError);
      runtime.rlog.warn(
        `Failed to record failed-build marker after build failure: ${detail}`,
      );
    }
    throw error;
  }

  runtime.logSummary(stages, startedAt);
  runtime.rlog.log(
    `dist size${"".padEnd(25)} ${formatBytes(folderSize(path.join(root, "dist")))}`,
  );
  runtime.rlog.success("InsightFlare build completed successfully.");
}

async function main(runtime: BuildRuntime): Promise<void> {
  await buildWorker(process.argv.slice(2), runtime);
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("build", "Build");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare build failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

#!/usr/bin/env tsx

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { type Locale, SUPPORTED_LOCALES } from "../src/lib/i18n/config";
import {
  type CommonOptions,
  createRuntime,
  hasFlag,
  localCli,
  parseCommonOptions,
  resolveViteBuildMode,
  type StageResult,
  targetEnv,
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

function prebuildArgs(options: CommonOptions): string[] {
  const args = [
    localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
    path.join(ROOT_DIR, "scripts", "prebuild.ts"),
    "--target",
    options.target,
    "--config",
    options.config,
    "--database",
    options.database,
  ];
  if (options.envName) {
    args.push("--env", options.envName);
  }
  if (options.skipSdk) {
    args.push("--skip-sdk");
  }
  return args;
}

let buildRuntime: ReturnType<typeof createRuntime> | undefined;

function getRuntime(): ReturnType<typeof createRuntime> {
  return (buildRuntime ??= createRuntime("build", "Build"));
}

async function verifySkillsManifest(options: CommonOptions): Promise<void> {
  await getRuntime().runCommand(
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

async function buildPackages(options: CommonOptions): Promise<void> {
  const packageRoot = path.join(ROOT_DIR, "packages");

  await getRuntime().runCommand(
    process.execPath,
    ["build.mjs"],
    targetEnv(options.target),
    path.join(packageRoot, "ui"),
    "node packages/ui/build.mjs",
  );
  await getRuntime().runCommand(
    process.execPath,
    ["build.mjs"],
    targetEnv(options.target),
    path.join(packageRoot, "product-ui"),
    "node packages/product-ui/build.mjs",
  );
}

async function runPrebuild(options: CommonOptions): Promise<void> {
  if (options.skipPrebuild) {
    getRuntime().rlog.info("Prebuild skipped.");
    return;
  }
  await getRuntime().runCommand(
    process.execPath,
    prebuildArgs(options),
    targetEnv(options.target),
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

async function runViteBuild(options: CommonOptions): Promise<void> {
  const runtime = getRuntime();
  const mode = resolveViteBuildMode(options.target);
  fs.rmSync(path.join(ROOT_DIR, "dist"), { recursive: true, force: true });
  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "vite", path.join("bin", "vite.js")),
      "build",
      "--mode",
      mode,
    ],
    {
      ...targetEnv(options.target),
      CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: path.resolve(
        ROOT_DIR,
        options.config,
      ),
      ...(options.envName ? { CLOUDFLARE_ENV: options.envName } : {}),
    },
    ROOT_DIR,
    `vite build --mode ${mode}`,
  );
  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "tsx", path.join("dist", "cli.mjs")),
      path.join(ROOT_DIR, "scripts", "prune-server-output.ts"),
    ],
    targetEnv(options.target),
    ROOT_DIR,
    "prune unreachable server modules",
  );
  const localeChunks = verifyClientLocaleChunks();
  runtime.rlog.info(
    `Verified per-locale client chunks: ${Object.values(localeChunks).join(", ")}`,
  );
}

async function main(): Promise<void> {
  const runtime = getRuntime();
  const options = parseCommonOptions(process.argv.slice(2));
  const startedAt = Date.now();
  const stages: StageResult[] = [];

  runtime.logHeader(options);
  runtime.assertEnvironment(options);

  stages.push(
    await runtime.runStage(1, 4, "Verifying skills manifest", () =>
      verifySkillsManifest(options),
    ),
  );
  stages.push(
    await runtime.runStage(2, 4, "Building UI packages", async () => {
      if (hasFlag(process.argv.slice(2), "skip-packages")) {
        runtime.rlog.info("Reusing UI packages built earlier in this check.");
        return;
      }
      await buildPackages(options);
    }),
  );
  stages.push(
    await runtime.runStage(3, 4, "Preparing build inputs", () =>
      runPrebuild(options),
    ),
  );
  stages.push(
    await runtime.runStage(4, 4, "Building Cloudflare worker", () =>
      runViteBuild(options),
    ),
  );

  runtime.logSummary(stages, startedAt);
  runtime.rlog.log(
    `dist size${"".padEnd(25)} ${formatBytes(folderSize(path.join(ROOT_DIR, "dist")))}`,
  );
  runtime.rlog.success("InsightFlare build completed successfully.");
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry && fileURLToPath(import.meta.url) === entry) {
  main().catch((error: unknown) => {
    const runtime = getRuntime();
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare build failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { experimental_readRawConfig } from "wrangler";

import { deploymentOrigin } from "../wrangler-env-overrides";
import { createScriptLogger } from "./logger";
import { LOGS_DIR, ROOT_DIR } from "./paths";

export type DeployTarget = "cf" | "demo" | "local";

export interface CommonOptions {
  allowRemote: boolean;
  config: string;
  database?: string;
  dryRun: boolean;
  envName?: string;
  skipPrebuild: boolean;
  skipSdk: boolean;
  target: DeployTarget;
}

export interface AssertEnvironmentOptions {
  readOnly?: boolean;
}

export interface RunCommandOptions {
  interactive?: boolean;
}

export interface StageResult {
  durationMs: number;
  name: string;
}

export interface ExecutionEnvironment {
  details: string[];
  isCloudflare: boolean;
  kind: "cf" | "local";
}

const LOCAL_CLOUDFLARE_SCRIPTS = new Set([
  "build",
  "db",
  "deploy",
  "ops",
  "prebuild",
  "publish",
]);

const DRY_RUN_SAFE_SCRIPTS = new Set([
  "build",
  "deploy",
  "prebuild",
  "publish",
]);

const D1_NAME_ENV_KEYS = [
  "INSIGHTFLARE_D1_DATABASE",
  "INSIGHTFLARE_D1_DATABASE_NAME",
  "D1_DATABASE_NAME",
];

export function readD1EnvOverride(
  env: NodeJS.ProcessEnv,
  envName?: string,
): string | undefined {
  const candidates = envName
    ? [
        ...D1_NAME_ENV_KEYS.map(
          (name) =>
            `INSIGHTFLARE_${envName.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_${name.replace(/^INSIGHTFLARE_/, "")}`,
        ),
        ...D1_NAME_ENV_KEYS,
      ]
    : D1_NAME_ENV_KEYS;
  for (const key of candidates) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface FlattenedArtifactConfigShape {
  definedEnvironments?: unknown;
  env?: Record<string, unknown>;
  no_bundle?: unknown;
  targetEnvironment?: unknown;
  topLevelName?: unknown;
}

export interface ResolvedEffectiveEnv {
  effectiveEnvName: string | undefined;
  flattenedGeneratedEnv: boolean;
  isFlattenedArtifact: boolean;
}

export function resolveEffectiveEnvName(
  configPath: string,
  rawConfig: FlattenedArtifactConfigShape,
  envName: string | undefined,
): ResolvedEffectiveEnv {
  const hasFlattenedArtifactMetadata =
    rawConfig.targetEnvironment !== undefined ||
    rawConfig.definedEnvironments !== undefined ||
    rawConfig.topLevelName !== undefined;
  if (
    hasFlattenedArtifactMetadata &&
    rawConfig.env &&
    Object.keys(rawConfig.env).length > 0
  ) {
    throw new Error(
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
      throw new Error(
        `Generated Wrangler config ${configPath} has an invalid targetEnvironment metadata value.`,
      );
    }
    const artifactTargetEnv =
      typeof rawConfig.targetEnvironment === "string"
        ? rawConfig.targetEnvironment.trim()
        : undefined;
    if (envName !== artifactTargetEnv) {
      if (artifactTargetEnv === undefined && envName !== undefined) {
        throw new Error(
          `Generated Wrangler config ${configPath} was built for the default environment (targetEnvironment is unset), not "${envName}". Rebuild with --env ${envName} (or CLOUDFLARE_ENV=${envName}) before deploying.`,
        );
      }
      if (artifactTargetEnv !== undefined && envName === undefined) {
        throw new Error(
          `Generated Wrangler config ${configPath} was built for environment "${artifactTargetEnv}", not the default environment. Rebuild without --env / CLOUDFLARE_ENV, or pass --env ${artifactTargetEnv}.`,
        );
      }
      throw new Error(
        `Generated Wrangler config ${configPath} was built for environment "${artifactTargetEnv}", not "${envName}". Rebuild with --env ${envName} (or CLOUDFLARE_ENV=${envName}) before deploying.`,
      );
    }
    return {
      effectiveEnvName: undefined,
      flattenedGeneratedEnv: envName !== undefined,
      isFlattenedArtifact: true,
    };
  }
  if (envName && rawConfig.env && Object.hasOwn(rawConfig.env, envName)) {
    return {
      effectiveEnvName: envName,
      flattenedGeneratedEnv: false,
      isFlattenedArtifact: false,
    };
  }
  return {
    effectiveEnvName: envName,
    flattenedGeneratedEnv: false,
    isFlattenedArtifact: false,
  };
}

export function validateEffectiveWranglerEnv(
  configPath: string,
  envName: string | undefined,
): ResolvedEffectiveEnv {
  if (!fs.existsSync(configPath)) {
    return {
      effectiveEnvName: envName,
      flattenedGeneratedEnv: false,
      isFlattenedArtifact: false,
    };
  }
  const { rawConfig } = experimental_readRawConfig({
    config: configPath,
  });
  return resolveEffectiveEnvName(
    configPath,
    rawConfig as FlattenedArtifactConfigShape,
    envName,
  );
}

interface WranglerDurableObjectBinding {
  class_name?: unknown;
  name?: unknown;
}

interface WranglerMigrationEntry {
  deleted_classes?: unknown;
  new_classes?: unknown;
  new_sqlite_classes?: unknown;
  renamed_classes?: unknown;
  tag?: unknown;
}

interface WranglerEffectiveConfigShape {
  durable_objects?: {
    bindings?: WranglerDurableObjectBinding[];
  };
  migrations?: WranglerMigrationEntry[];
  vars?: Record<string, unknown>;
}

function hasEffectiveDurableObjectClass(
  migrations: readonly WranglerMigrationEntry[],
  className: string,
): boolean {
  const activeClasses = new Set<string>();
  for (const entry of migrations) {
    if (typeof entry?.tag !== "string" || !entry.tag.trim()) continue;
    if (Array.isArray(entry.renamed_classes)) {
      const renamedFrom = new Set<string>();
      const renamedTo = new Set<string>();
      for (const item of entry.renamed_classes) {
        if (!item || typeof item !== "object") continue;
        const from =
          typeof (item as { from?: unknown }).from === "string"
            ? (item as { from: string }).from.trim()
            : "";
        const to =
          typeof (item as { to?: unknown }).to === "string"
            ? (item as { to: string }).to.trim()
            : "";
        if (from && activeClasses.has(from)) {
          renamedFrom.add(from);
          if (to) renamedTo.add(to);
        }
      }
      for (const name of renamedFrom) {
        activeClasses.delete(name);
      }
      for (const name of renamedTo) {
        activeClasses.add(name);
      }
    }
    if (Array.isArray(entry.new_sqlite_classes)) {
      for (const name of entry.new_sqlite_classes) {
        if (typeof name === "string" && name.trim()) {
          activeClasses.add(name.trim());
        }
      }
    }
    if (Array.isArray(entry.new_classes)) {
      for (const name of entry.new_classes) {
        if (typeof name === "string" && name.trim()) {
          activeClasses.add(name.trim());
        }
      }
    }
    if (Array.isArray(entry.deleted_classes)) {
      for (const name of entry.deleted_classes) {
        if (typeof name === "string" && name.trim()) {
          activeClasses.delete(name.trim());
        }
      }
    }
  }
  return activeClasses.has(className);
}

export function validateTaskRunnerBinding(
  configPath: string,
  options: {
    configLabel?: string;
    envName?: string;
    target?: DeployTarget;
  } = {},
): void {
  if (options.target === "demo" || !fs.existsSync(configPath)) {
    return;
  }
  const displayConfigPath = options.configLabel ?? configPath;
  const { rawConfig } = experimental_readRawConfig({
    config: configPath,
  });
  const { effectiveEnvName } = resolveEffectiveEnvName(
    displayConfigPath,
    rawConfig as FlattenedArtifactConfigShape,
    options.envName,
  );
  const selected = (
    effectiveEnvName ? rawConfig.env?.[effectiveEnvName] : rawConfig
  ) as WranglerEffectiveConfigShape | undefined;
  if (!selected) {
    throw new Error(
      `Wrangler environment "${effectiveEnvName}" was not found in ${displayConfigPath}.`,
    );
  }
  if (String(selected.vars?.DISABLE_CRON_TASKS ?? "").trim() === "1") {
    return;
  }

  const bindings = selected.durable_objects?.bindings ?? [];
  const hasBinding = bindings.some(
    (entry) =>
      entry?.name === "TASK_RUNNER_DO" && entry?.class_name === "TaskRunner",
  );
  const migrations =
    selected.migrations ??
    (rawConfig as WranglerEffectiveConfigShape).migrations ??
    [];
  const hasMigration = hasEffectiveDurableObjectClass(migrations, "TaskRunner");

  if (hasBinding && hasMigration) {
    return;
  }

  const missing: string[] = [];
  if (!hasBinding) {
    missing.push('TASK_RUNNER_DO binding (class_name = "TaskRunner")');
  }
  if (!hasMigration) {
    missing.push('TaskRunner Durable Object migration (tag = "v5")');
  }
  const envLabel = effectiveEnvName
    ? `environment "${effectiveEnvName}" of ${displayConfigPath}`
    : displayConfigPath;
  throw new Error(
    `Wrangler config ${envLabel} is missing ${missing.join(" and ")}. ` +
      `Copy both the [[durable_objects.bindings]] entry for TASK_RUNNER_DO (class_name = "TaskRunner") ` +
      `and the [[migrations]] v5 block (new_sqlite_classes = ["TaskRunner"]) from wrangler.toml, ` +
      `or set DISABLE_CRON_TASKS = "1" when background scheduled tasks are intentionally disabled.`,
  );
}

function canonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const missingSegments: string[] = [];
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...missingSegments);
}

export const GENERATED_ARTIFACT_PROVENANCE_FILENAME =
  "insightflare-build-target.json";

export const FAILED_BUILD_MARKER_FILENAME = "insightflare-build-failed.json";

export type FailedBuildMarkerStatus = "in-progress" | "failed";

export interface FailedBuildMarker {
  envName: string | null;
  failedAt: string;
  reason: string;
  sourceConfigPath: string;
  status?: FailedBuildMarkerStatus;
  target: DeployTarget;
  version: 1;
}

export function failedBuildMarkerPath(rootDir = ROOT_DIR): string {
  return path.join(rootDir, ".cache", FAILED_BUILD_MARKER_FILENAME);
}

export function writeFailedBuildMarker(options: {
  envName?: string;
  reason: string;
  rootDir?: string;
  sourceConfigPath: string;
  status?: FailedBuildMarkerStatus;
  target: DeployTarget;
}): FailedBuildMarker {
  const marker: FailedBuildMarker = {
    envName: options.envName ?? null,
    failedAt: new Date().toISOString(),
    reason: options.reason,
    sourceConfigPath: canonicalPath(options.sourceConfigPath),
    status: options.status ?? "failed",
    target: options.target,
    version: 1,
  };
  const markerPath = failedBuildMarkerPath(options.rootDir);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
}

export function clearFailedBuildMarker(rootDir = ROOT_DIR): void {
  fs.rmSync(failedBuildMarkerPath(rootDir), { force: true });
}

export function assertNoFailedBuildMarker(rootDir = ROOT_DIR): void {
  const markerPath = failedBuildMarkerPath(rootDir);
  if (!fs.existsSync(markerPath)) {
    return;
  }
  let details = "";
  let status: FailedBuildMarkerStatus = "failed";
  try {
    const parsed = JSON.parse(
      fs.readFileSync(markerPath, "utf8"),
    ) as Partial<FailedBuildMarker>;
    if (parsed.status === "in-progress" || parsed.status === "failed") {
      status = parsed.status;
    }
    const parts: string[] = [];
    if (typeof parsed.target === "string" && parsed.target.trim()) {
      parts.push(`target "${parsed.target.trim()}"`);
    }
    if (typeof parsed.envName === "string" && parsed.envName.trim()) {
      parts.push(`env "${parsed.envName.trim()}"`);
    }
    if (typeof parsed.reason === "string" && parsed.reason.trim()) {
      parts.push(`reason: ${parsed.reason.trim()}`);
    }
    if (parts.length > 0) {
      details = ` (${parts.join(", ")})`;
    }
  } catch {
    // Malformed or unreadable marker still fails closed.
  }
  const summary =
    status === "in-progress"
      ? "the last build did not complete"
      : "the last build failed";
  throw new Error(
    `Refusing default deploy because ${summary}${details} (marker: ${markerPath}). Run a successful \`pnpm run build\` (or \`pnpm run publish\`) before deploying, or pass \`--config\` explicitly.`,
  );
}

export interface GeneratedArtifactProvenance {
  artifactPath: string;
  artifactSha256: string;
  envName: string | null;
  sourceConfigPath: string;
  sourceConfigSha256: string;
  target: DeployTarget;
  version: 1;
}

export function generatedArtifactProvenancePath(artifactPath: string): string {
  return path.join(
    path.dirname(artifactPath),
    ".vite",
    GENERATED_ARTIFACT_PROVENANCE_FILENAME,
  );
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function writeGeneratedArtifactProvenance(options: {
  artifactPath: string;
  envName?: string;
  sourceConfigPath: string;
  target: DeployTarget;
}): GeneratedArtifactProvenance {
  const provenance: GeneratedArtifactProvenance = {
    artifactPath: canonicalPath(options.artifactPath),
    artifactSha256: sha256File(options.artifactPath),
    envName: options.envName ?? null,
    sourceConfigPath: canonicalPath(options.sourceConfigPath),
    sourceConfigSha256: sha256File(options.sourceConfigPath),
    target: options.target,
    version: 1,
  };
  const provenancePath = generatedArtifactProvenancePath(options.artifactPath);
  fs.mkdirSync(path.dirname(provenancePath), { recursive: true });
  fs.writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}

export function readGeneratedArtifactProvenance(
  artifactPath: string,
): GeneratedArtifactProvenance | null {
  const provenancePath = generatedArtifactProvenancePath(artifactPath);
  if (!fs.existsSync(provenancePath)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
  } catch {
    throw new Error(
      `Malformed build provenance metadata at ${provenancePath}. Rebuild before deploying.`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(
      `Malformed build provenance metadata at ${provenancePath}. Rebuild before deploying.`,
    );
  }
  const candidate = parsed as Record<string, unknown>;
  const validTarget =
    candidate.target === "cf" ||
    candidate.target === "demo" ||
    candidate.target === "local";
  const validEnvName =
    candidate.envName === null ||
    (typeof candidate.envName === "string" &&
      candidate.envName.trim().length > 0);
  if (
    candidate.version !== 1 ||
    typeof candidate.artifactPath !== "string" ||
    !candidate.artifactPath ||
    typeof candidate.artifactSha256 !== "string" ||
    !candidate.artifactSha256 ||
    typeof candidate.sourceConfigPath !== "string" ||
    !candidate.sourceConfigPath ||
    typeof candidate.sourceConfigSha256 !== "string" ||
    !candidate.sourceConfigSha256 ||
    !validTarget ||
    !validEnvName
  ) {
    throw new Error(
      `Malformed build provenance metadata at ${provenancePath}. Rebuild before deploying.`,
    );
  }
  return candidate as unknown as GeneratedArtifactProvenance;
}

interface TargetIdentityConfigShape {
  account_id?: unknown;
  d1_databases?: Array<{
    binding?: unknown;
    database_id?: unknown;
    database_name?: unknown;
  }>;
  durable_objects?: {
    bindings?: Array<{
      class_name?: unknown;
      name?: unknown;
      script_name?: unknown;
    }>;
  };
  env?: Record<string, TargetIdentityConfigShape>;
  name?: unknown;
  route?: unknown;
  routes?: unknown;
  topLevelName?: unknown;
  vars?: Record<string, unknown>;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeD1Bindings(config: TargetIdentityConfigShape): string {
  const entries = (config.d1_databases ?? []).map((entry) => ({
    binding: normalizeOptionalString(entry?.binding) ?? "",
    database_id: normalizeOptionalString(entry?.database_id) ?? "",
    database_name: normalizeOptionalString(entry?.database_name) ?? "",
  }));
  entries.sort((a, b) =>
    `${a.binding}\0${a.database_name}\0${a.database_id}`.localeCompare(
      `${b.binding}\0${b.database_name}\0${b.database_id}`,
    ),
  );
  return JSON.stringify(entries);
}

function normalizeDurableObjectBindings(
  config: TargetIdentityConfigShape,
): string {
  const entries = (config.durable_objects?.bindings ?? []).map((entry) => ({
    class_name: normalizeOptionalString(entry?.class_name) ?? "",
    name: normalizeOptionalString(entry?.name) ?? "",
    script_name: normalizeOptionalString(entry?.script_name) ?? "",
  }));
  entries.sort((a, b) =>
    `${a.name}\0${a.class_name}\0${a.script_name}`.localeCompare(
      `${b.name}\0${b.class_name}\0${b.script_name}`,
    ),
  );
  return JSON.stringify(entries);
}

function normalizeRouteEntry(route: unknown): string {
  if (typeof route === "string") {
    return JSON.stringify({
      custom_domain: false,
      pattern: route.trim(),
      zone_id: "",
      zone_name: "",
    });
  }
  if (!route || typeof route !== "object") {
    return JSON.stringify(route ?? null);
  }
  const obj = route as Record<string, unknown>;
  return JSON.stringify({
    custom_domain: obj.custom_domain === true,
    pattern: normalizeOptionalString(obj.pattern) ?? "",
    zone_id: normalizeOptionalString(obj.zone_id) ?? "",
    zone_name: normalizeOptionalString(obj.zone_name) ?? "",
  });
}

function normalizeRouteField(value: unknown): unknown {
  return value === "" ? undefined : value;
}

function resolveEffectiveRouteConfig(
  sourceShape: TargetIdentityConfigShape,
  envName: string | undefined,
): Pick<TargetIdentityConfigShape, "route" | "routes"> {
  const topRoute = normalizeRouteField(sourceShape.route);
  const topRoutes = sourceShape.routes;
  if (!envName) {
    return {
      route: topRoute,
      routes: topRoutes,
    };
  }
  const selectedEnv = sourceShape.env?.[envName];
  if (!selectedEnv) {
    return {
      route: undefined,
      routes: undefined,
    };
  }
  const envRoute = normalizeRouteField(selectedEnv.route);
  return {
    route: envRoute !== undefined ? envRoute : topRoute,
    routes: selectedEnv.routes !== undefined ? selectedEnv.routes : topRoutes,
  };
}

function normalizeRoutes(config: TargetIdentityConfigShape): string {
  const normalizedRoute = normalizeRouteField(config.route);
  const rawRoutes = Array.isArray(config.routes)
    ? [
        ...config.routes,
        ...(normalizedRoute !== undefined ? [normalizedRoute] : []),
      ]
    : normalizedRoute !== undefined
      ? [normalizedRoute]
      : [];
  return JSON.stringify(rawRoutes.map(normalizeRouteEntry).sort());
}

export function assertGeneratedArtifactMatchesSourceConfig(options: {
  artifactPath: string;
  envName?: string;
  requireProvenance: boolean;
  sourceConfigPath: string;
  target: DeployTarget;
}): void {
  const provenance = readGeneratedArtifactProvenance(options.artifactPath);
  const envSuffix = options.envName ? ` (env "${options.envName}")` : "";
  if (!provenance) {
    if (options.requireProvenance) {
      throw new Error(
        `Generated Wrangler artifact ${options.artifactPath} has no build provenance binding it to source config ${options.sourceConfigPath}${envSuffix}. Rebuild with \`pnpm run build --config ...\` (or \`pnpm run publish --config ...\`), or pass the flattened artifact directly to \`--config\`.`,
      );
    }
  } else {
    const actualArtifactPath = canonicalPath(options.artifactPath);
    const actualArtifactSha = sha256File(options.artifactPath);
    if (
      provenance.artifactPath !== actualArtifactPath ||
      provenance.artifactSha256 !== actualArtifactSha
    ) {
      throw new Error(
        `Generated Wrangler artifact ${options.artifactPath} was modified after build and no longer matches its build provenance. Rebuild before deploying.`,
      );
    }
    const actualSourcePath = canonicalPath(options.sourceConfigPath);
    if (provenance.sourceConfigPath !== actualSourcePath) {
      throw new Error(
        `Generated Wrangler artifact ${options.artifactPath} was built from ${provenance.sourceConfigPath}, not ${options.sourceConfigPath}. Rebuild with the selected config before deploying.`,
      );
    }
    const actualSourceSha = sha256File(options.sourceConfigPath);
    if (provenance.sourceConfigSha256 !== actualSourceSha) {
      throw new Error(
        `Source Wrangler config ${options.sourceConfigPath} changed after ${options.artifactPath} was built. Rebuild before deploying.`,
      );
    }
    const provenanceEnv = provenance.envName ?? undefined;
    if (provenanceEnv !== options.envName) {
      const builtLabel = provenanceEnv
        ? `environment "${provenanceEnv}"`
        : "the default environment";
      const requestedLabel = options.envName
        ? `environment "${options.envName}"`
        : "the default environment";
      throw new Error(
        `Generated Wrangler artifact ${options.artifactPath} was built for ${builtLabel}, not ${requestedLabel}. Rebuild before deploying.`,
      );
    }
    if (provenance.target !== options.target) {
      throw new Error(
        `Generated Wrangler artifact ${options.artifactPath} was built for target "${provenance.target}", not "${options.target}". Rebuild before deploying.`,
      );
    }
  }

  if (
    !fs.existsSync(options.sourceConfigPath) ||
    !fs.existsSync(options.artifactPath)
  ) {
    return;
  }

  const { rawConfig: sourceRaw } = experimental_readRawConfig({
    config: options.sourceConfigPath,
  });
  const { rawConfig: artifactRaw } = experimental_readRawConfig({
    config: options.artifactPath,
  });
  const sourceShape = sourceRaw as TargetIdentityConfigShape;
  const artifactShape = artifactRaw as TargetIdentityConfigShape;
  const selectedSource = options.envName
    ? sourceShape.env?.[options.envName]
    : sourceShape;
  if (!selectedSource) {
    throw new Error(
      `Wrangler environment "${options.envName}" was not found in ${options.sourceConfigPath}.`,
    );
  }

  const mismatches: string[] = [];
  const sourceTopLevelName = normalizeOptionalString(sourceShape.name);
  const expectedWorkerName = options.envName
    ? (normalizeOptionalString(selectedSource.name) ??
      (sourceTopLevelName
        ? `${sourceTopLevelName}-${options.envName}`
        : undefined))
    : sourceTopLevelName;
  const artifactWorkerName = normalizeOptionalString(artifactShape.name);
  if (expectedWorkerName !== artifactWorkerName) {
    mismatches.push(
      `worker name (source "${expectedWorkerName ?? ""}", artifact "${artifactWorkerName ?? ""}")`,
    );
  }

  const artifactTopLevelName = normalizeOptionalString(
    artifactShape.topLevelName,
  );
  if (
    artifactTopLevelName !== undefined &&
    sourceTopLevelName !== undefined &&
    artifactTopLevelName !== sourceTopLevelName
  ) {
    mismatches.push(
      `top-level worker name (source "${sourceTopLevelName}", artifact "${artifactTopLevelName}")`,
    );
  }

  const expectedAccountId =
    normalizeOptionalString(selectedSource.account_id) ??
    normalizeOptionalString(sourceShape.account_id);
  const artifactAccountId = normalizeOptionalString(artifactShape.account_id);
  if (expectedAccountId !== artifactAccountId) {
    mismatches.push("account_id");
  }

  if (
    normalizeD1Bindings(selectedSource) !== normalizeD1Bindings(artifactShape)
  ) {
    mismatches.push("D1 database bindings");
  }

  const effectiveSourceRoutes = resolveEffectiveRouteConfig(
    sourceShape,
    options.envName,
  );
  const sourceOrigin = deploymentOrigin(effectiveSourceRoutes, undefined);
  const artifactOrigin = deploymentOrigin(artifactShape, undefined);
  if (
    sourceOrigin !== artifactOrigin ||
    normalizeRoutes(effectiveSourceRoutes) !== normalizeRoutes(artifactShape)
  ) {
    mismatches.push("public origin / routes");
  }

  if (
    normalizeDurableObjectBindings(selectedSource) !==
    normalizeDurableObjectBindings(artifactShape)
  ) {
    mismatches.push("Durable Object bindings");
  }

  const sourceDisableCron = String(
    selectedSource.vars?.DISABLE_CRON_TASKS ?? "",
  ).trim();
  const artifactDisableCron = String(
    artifactShape.vars?.DISABLE_CRON_TASKS ?? "",
  ).trim();
  if (sourceDisableCron !== artifactDisableCron) {
    mismatches.push("DISABLE_CRON_TASKS");
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Generated Wrangler artifact ${options.artifactPath} does not match source config ${options.sourceConfigPath}${envSuffix}: ${mismatches.join(", ")} differ. Rebuild with \`pnpm run build\` (or \`pnpm run publish\`) using the selected config before deploying.`,
    );
  }
}

function isPathInsideDirectory(
  parentDir: string,
  candidatePath: string,
): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

export function assertConfigNotInBuildOutput(
  configPath: string,
  rootDir = ROOT_DIR,
): void {
  const distDir = path.resolve(rootDir, "dist");
  const resolvedConfig = resolveConfigPath(configPath, rootDir);
  const realDistDir = canonicalPath(distDir);
  const realConfigPath = canonicalPath(resolvedConfig);

  if (
    isPathInsideDirectory(distDir, resolvedConfig) ||
    isPathInsideDirectory(realDistDir, realConfigPath)
  ) {
    throw new Error(
      `Refusing to use Wrangler config inside the cleaned build output directory (${distDir}): ${resolvedConfig}. Build and publish remove dist/ before running Vite; use a source config (e.g. wrangler.toml) to build, or run \`pnpm run deploy\` directly for built artifacts.`,
    );
  }
}

export function assertBuildConfigAllowed(
  configPath: string,
  envName: string | undefined,
  rootDir = ROOT_DIR,
): ResolvedEffectiveEnv {
  const resolvedConfig = resolveConfigPath(configPath, rootDir);
  assertConfigNotInBuildOutput(resolvedConfig, rootDir);
  const resolvedEnv = validateEffectiveWranglerEnv(resolvedConfig, envName);
  if (resolvedEnv.isFlattenedArtifact) {
    throw new Error(
      `Refusing to use flattened generated Wrangler artifact ${resolvedConfig} as a build or publish input. Use a source config (e.g. wrangler.toml) to build, or run \`pnpm run deploy\` directly to deploy a built artifact.`,
    );
  }
  return resolvedEnv;
}

interface D1DatabaseEntry {
  binding: string;
  database_name?: string;
  database_id?: string;
}

function readD1Databases(
  configPath: string,
  envName?: string,
): D1DatabaseEntry[] {
  const { rawConfig } = experimental_readRawConfig({
    config: configPath,
  });
  const { effectiveEnvName } = resolveEffectiveEnvName(
    configPath,
    rawConfig as FlattenedArtifactConfigShape,
    envName,
  );
  const selected = effectiveEnvName
    ? rawConfig.env?.[effectiveEnvName]
    : rawConfig;
  if (!selected) {
    throw new Error(
      `Wrangler environment "${effectiveEnvName}" was not found in ${configPath}.`,
    );
  }
  return (selected.d1_databases ?? []) as D1DatabaseEntry[];
}

function findUniqueDbBindingWithList(
  configPath: string,
  envName?: string,
): { db: D1DatabaseEntry | null; databases: D1DatabaseEntry[] } {
  const databases = readD1Databases(configPath, envName);
  const matches = databases.filter(
    (entry) => entry.binding === "DB" || entry.database_name === "DB",
  );
  if (matches.length === 0) return { db: null, databases };
  const db = matches[0];
  if (matches.length !== 1 || db?.binding !== "DB") {
    throw new Error(
      "Cannot identify a unique Worker DB binding in Wrangler config.",
    );
  }
  return { db, databases };
}

export function resolveD1DatabaseTarget(
  configPath: string,
  envName?: string,
  explicitDatabase?: string,
): string {
  const explicit = explicitDatabase?.trim();
  if (explicit) {
    if (fs.existsSync(configPath)) {
      const databases = readD1Databases(configPath, envName);
      const matches = databases.filter(
        (entry) =>
          entry.binding === explicit || entry.database_name === explicit,
      );
      if (matches.length > 1) {
        throw new Error(
          `Ambiguous D1 database target "${explicit}" matches multiple bindings or database names in Wrangler config.`,
        );
      }
    }
    return explicit;
  }

  const { db, databases } = findUniqueDbBindingWithList(configPath, envName);
  if (!db) {
    throw new Error(
      "Cannot identify a unique Worker DB binding in Wrangler config.",
    );
  }
  const target = db.database_name?.trim() || "DB";
  const aliasMatches = databases.filter(
    (entry) => entry.binding === target || entry.database_name === target,
  );
  if (aliasMatches.length !== 1 || aliasMatches[0] !== db) {
    throw new Error(
      `Cannot identify a unique Worker DB target "${target}" in Wrangler config.`,
    );
  }
  return target;
}

export function resolveD1CreateName(options: {
  configPath: string;
  env?: NodeJS.ProcessEnv;
  envName?: string;
  explicitDatabase?: string;
  explicitName?: string;
}): string {
  const explicitName = options.explicitName?.trim();
  if (explicitName) return explicitName;

  const explicitDatabase = options.explicitDatabase?.trim();
  if (explicitDatabase) return explicitDatabase;

  const envOverride = readD1EnvOverride(
    options.env ?? process.env,
    options.envName,
  );
  if (envOverride) return envOverride;

  if (fs.existsSync(options.configPath)) {
    const { db } = findUniqueDbBindingWithList(
      options.configPath,
      options.envName,
    );
    const configuredName = db?.database_name?.trim();
    if (configuredName) return configuredName;
  }

  return "insightflare";
}

export function readOption(argv: string[], name: string): string | undefined {
  const flag = `--${name}`;
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (current === flag) {
      return argv[index + 1];
    }
    if (current.startsWith(`${flag}=`)) {
      return current.slice(flag.length + 1);
    }
  }
  return undefined;
}

export function hasFlag(argv: string[], name: string): boolean {
  const flag = `--${name}`;
  const valuedPrefix = `${flag}=`;
  let found = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(valuedPrefix)) {
      throw new Error(`Use ${flag} without a value`);
    }
    if (arg === flag) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        throw new Error(`Use ${flag} without a value`);
      }
      found = true;
    }
  }
  return found;
}

export function parseTarget(value: string | undefined): DeployTarget {
  const normalized = String(value || "cf")
    .trim()
    .toLowerCase();
  if (normalized === "local") return "local";
  if (normalized === "demo") return "demo";
  if (normalized === "cf" || normalized === "cloudflare") return "cf";
  throw new Error(`Unsupported target: ${value}`);
}

export function resolveViteBuildMode(target: DeployTarget): string {
  // Vite reserves "local" for .env.*.local files, so it is not a valid mode.
  return target === "cf"
    ? "production"
    : target === "demo"
      ? "demo"
      : "development";
}

export function resolveEnvName(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const cliEnv = readOption(argv, "env");
  if (cliEnv !== undefined) {
    return cliEnv.trim() || undefined;
  }
  return (
    env.INSIGHTFLARE_ENV?.trim() || env.CLOUDFLARE_ENV?.trim() || undefined
  );
}

export function parseCommonOptions(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): CommonOptions {
  const target = parseTarget(readOption(argv, "target"));
  const config =
    readOption(argv, "config") ??
    env.INSIGHTFLARE_WRANGLER_CONFIG ??
    (target === "demo" ? "wrangler.demo.toml" : "wrangler.toml");

  return {
    allowRemote: hasFlag(argv, "allow-remote"),
    config,
    database: readOption(argv, "database"),
    dryRun: hasFlag(argv, "dry-run"),
    envName: resolveEnvName(argv, env),
    skipPrebuild: hasFlag(argv, "skip-prebuild"),
    skipSdk: hasFlag(argv, "skip-sdk"),
    target,
  };
}

export function detectExecutionEnvironment(): ExecutionEnvironment {
  const details: string[] = [];
  const cwd = process.cwd().replace(/\\/g, "/");

  if (process.env.CF_PAGES === "1") details.push("CF_PAGES=1");

  const markerNames = [
    "CF_BUILD_ID",
    "CF_BUILD_TOKEN",
    "CLOUDFLARE_BUILD_ID",
    "CLOUDFLARE_BUILD_TOKEN",
    "WORKERS_CI",
  ];
  for (const name of markerNames) {
    if (process.env[name]) details.push(`${name}=set`);
  }

  if (cwd.includes("/opt/buildhome/")) {
    details.push(`cwd=${cwd}`);
  }

  const isCloudflare = details.length > 0;
  return {
    details: details.length > 0 ? details : [`cwd=${cwd}`],
    isCloudflare,
    kind: isCloudflare ? "cf" : "local",
  };
}

export function targetSuggestion(
  scriptName: string,
  target: DeployTarget,
): string {
  if (target === "cf") {
    if (scriptName === "build")
      return "Use `pnpm run build:local` locally, or pass `--allow-remote` to explicitly allow remote Cloudflare operations.";
    if (scriptName === "prebuild")
      return "Use `pnpm run build:pre:local` locally, or pass `--allow-remote` to explicitly allow remote D1 migrations.";
    if (scriptName === "deploy")
      return "Run this in Cloudflare CI, use `--dry-run`, or pass `--allow-remote` to explicitly deploy from a local terminal.";
    if (scriptName === "publish")
      return "Run this in Cloudflare CI, use `--dry-run`, or pass `--allow-remote` to explicitly publish from a local terminal.";
    if (scriptName === "db")
      return "Use `pnpm run db:migrate:local` for local D1, or pass `--target cf --allow-remote` to explicitly mutate remote D1.";
    if (scriptName === "ops")
      return "Pass `--allow-remote` to explicitly run mutating Cloudflare operations from a local terminal.";
  }

  if (target === "local") {
    if (scriptName === "build") return "Use `pnpm run build` in Cloudflare.";
    if (scriptName === "prebuild")
      return "Use `pnpm run build:pre` in Cloudflare.";
  }

  return "Choose the command whose target matches the current environment.";
}

export function targetEnv(
  target: DeployTarget,
  options?: { envName?: string; syncEnv?: boolean },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(target === "demo" ? { DEMO_MODE: "1" } : {}),
  };
  if (options?.syncEnv) {
    if (options.envName) {
      env.CLOUDFLARE_ENV = options.envName;
      env.INSIGHTFLARE_ENV = options.envName;
    } else {
      delete env.CLOUDFLARE_ENV;
      delete env.INSIGHTFLARE_ENV;
    }
  }
  return env;
}

export function resolveConfigPath(config: string, rootDir = ROOT_DIR): string {
  return path.isAbsolute(config) ? config : path.resolve(rootDir, config);
}

export function quoteArg(value: string): string {
  return /\s/.test(value) ? JSON.stringify(value) : value;
}

export function commandLine(command: string, args: string[]): string {
  return [command, ...args.map(quoteArg)].join(" ");
}

export function normalizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => {
      return entry[1] !== undefined;
    }),
  ) as NodeJS.ProcessEnv;
}

export function createRuntime(scriptName: string, title: string) {
  const logFile = `${scriptName}.log`;
  const logFilePath = path.join(LOGS_DIR, logFile);
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.writeFileSync(logFilePath, "");

  const rlog = createScriptLogger({ logFile });

  function logHeader(options: CommonOptions): void {
    const environment = detectExecutionEnvironment();
    rlog.log();
    rlog.log(`InsightFlare ${title}`);
    rlog.log();
    rlog.info(`Target: ${options.target}`);
    rlog.info(`Environment: ${environment.kind}`);
    rlog.info(`Environment detail: ${environment.details.join(", ")}`);
    rlog.info(`Config: ${options.config}`);
    if (options.envName) rlog.info(`Wrangler env: ${options.envName}`);
    if (options.dryRun) rlog.info("Dry run: enabled");
    if (options.allowRemote) rlog.info("Allow remote: enabled");
    rlog.info(`Log file: ${logFilePath}`);
  }

  function appendLog(chunk: Buffer | string): void {
    fs.appendFileSync(logFilePath, chunk);
  }

  function runCommand(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv = process.env,
    cwd = ROOT_DIR,
    displayCommand = commandLine(command, args),
    options: RunCommandOptions = {},
  ): Promise<void> {
    rlog.info(`$ ${displayCommand}`);
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: normalizeEnv(env),
        stdio: options.interactive ? "inherit" : ["ignore", "pipe", "pipe"],
      });

      if (!options.interactive) {
        child.stdout?.on("data", (chunk: Buffer) => {
          process.stdout.write(chunk);
          appendLog(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          process.stderr.write(chunk);
          appendLog(chunk);
        });
      }
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code === 0) {
          resolve();
          return;
        }
        const reason =
          signal !== null
            ? `Command terminated by signal ${signal}`
            : `Command failed with exit code ${code ?? 1}`;
        reject(new Error(`${reason}: ${displayCommand}`));
      });
    });
  }

  async function runStage(
    index: number,
    total: number,
    name: string,
    task: () => Promise<void> | void,
  ): Promise<StageResult> {
    const startedAt = Date.now();
    rlog.log();
    rlog.info(`[${index}/${total}] ${name}`);
    await task();
    const durationMs = Date.now() - startedAt;
    rlog.success(`Done in ${(durationMs / 1000).toFixed(2)}s`);
    return { durationMs, name };
  }

  function logSummary(stages: StageResult[], startedAt: number): void {
    const totalMs = Date.now() - startedAt;
    rlog.log();
    rlog.success("Summary:");
    rlog.log("----------------------------------------");
    for (const stage of stages) {
      rlog.log(
        `${stage.name.padEnd(35)} ${(stage.durationMs / 1000).toFixed(2)}s`,
      );
    }
    rlog.log(`Total time${"".padEnd(25)} ${(totalMs / 1000).toFixed(2)}s`);
    rlog.log(`Log file${"".padEnd(27)} ${logFilePath}`);
    rlog.log("----------------------------------------");
  }

  function assertEnvironment(
    options: CommonOptions,
    assertOptions: AssertEnvironmentOptions = {},
  ): void {
    const environment = detectExecutionEnvironment();
    const allowLocalCloudflare = LOCAL_CLOUDFLARE_SCRIPTS.has(scriptName);
    const isNonMutatingLocalCloudflare =
      Boolean(assertOptions.readOnly) ||
      (options.dryRun && DRY_RUN_SAFE_SCRIPTS.has(scriptName));
    const wrongCloudflareTarget =
      options.target === "cf" &&
      !environment.isCloudflare &&
      !allowLocalCloudflare;
    const needsRemoteOptIn =
      options.target === "cf" &&
      !environment.isCloudflare &&
      allowLocalCloudflare &&
      !isNonMutatingLocalCloudflare &&
      !options.allowRemote;
    const wrongLocalTarget =
      options.target === "local" && environment.isCloudflare;

    if (!wrongCloudflareTarget && !wrongLocalTarget && !needsRemoteOptIn) {
      if (
        options.target === "cf" &&
        !environment.isCloudflare &&
        allowLocalCloudflare
      ) {
        rlog.info(
          isNonMutatingLocalCloudflare
            ? "Running non-mutating Cloudflare command locally."
            : "Running remote Cloudflare target locally (--allow-remote).",
        );
      }
      return;
    }

    rlog.error(
      needsRemoteOptIn
        ? "Remote Cloudflare mutation requires explicit opt-in."
        : "Target/environment mismatch.",
    );
    rlog.error(`Target: ${options.target}`);
    rlog.error(`Current environment: ${environment.kind}`);
    rlog.error(`Environment detail: ${environment.details.join(", ")}`);
    rlog.error(targetSuggestion(scriptName, options.target));
    throw new Error(
      needsRemoteOptIn
        ? `Refusing to run remote ${scriptName}:cf locally without --allow-remote.`
        : `Refusing to run ${scriptName}:${options.target} here.`,
    );
  }

  return {
    assertEnvironment,
    logFilePath,
    logHeader,
    logSummary,
    rlog,
    runCommand,
    runStage,
  };
}

export function localCli(rootDir: string, packageName: string, bin: string) {
  const candidate = path.join(rootDir, "node_modules", packageName, bin);
  if (fs.existsSync(candidate)) return candidate;
  throw new Error(`Cannot resolve local ${packageName} CLI (${candidate})`);
}

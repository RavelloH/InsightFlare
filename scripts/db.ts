#!/usr/bin/env tsx

import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  LEGACY_FENCED_TABLES,
  legacyRepairStatements,
  legacyUnfenceSql,
  legacyVerificationStatements,
} from "../src/lib/edge/events/legacy-recovery";
import { EVENT_M3_AUDIT_SQL } from "./schema/event-m3-audit";
import {
  type CommonOptions,
  createRuntime,
  type DeployTarget,
  detectExecutionEnvironment,
  localCli,
  parseCommonOptions,
  readD1EnvOverride,
  readOption,
  resolveConfigPath,
  resolveD1CreateName,
  resolveD1DatabaseTarget,
  type StageResult,
  targetEnv,
  validateEffectiveWranglerEnv,
} from "./shared/deploy-runtime";
import { ROOT_DIR } from "./shared/paths";

type DbRuntime = ReturnType<typeof createRuntime>;

const EVENT_ACTIONS = {
  // Read-only: a single SELECT describing the legacy event migration.
  "audit:events": EVENT_M3_AUDIT_SQL,
  // Read-only: upgrade phase, M3 runtime observation and cleanup hold.
  "events:status": `SELECT phase, phase_changed_at, runtime_first_seen_at, runtime_last_seen_at,
    runtime_ticks, cleanup_hold, recoveries FROM event_m3_upgrade_state`,
  // Keep the legacy tables (and the unfence recovery) available.
  "events:hold":
    "UPDATE event_m3_upgrade_state SET cleanup_hold = 1 WHERE id = 1",
  "events:release":
    "UPDATE event_m3_upgrade_state SET cleanup_hold = 0 WHERE id = 1",
  // Controlled recovery when the M3 Worker cannot be deployed after 0059:
  // atomically refused once M3 holds any independent fact.
  "events:unfence": legacyUnfenceSql(),
} as const;
type EventAction = keyof typeof EVENT_ACTIONS;

export type DbAction =
  "create" | "migrate" | "migration:create" | "events:repair" | EventAction;

const READ_ONLY_DB_ACTIONS = new Set<DbAction>([
  "audit:events",
  "events:status",
]);

export interface DbOptions extends CommonOptions {
  action: DbAction;
  name?: string;
}

function parseAction(value: string | undefined): DbAction {
  const normalized = String(value || "migrate")
    .trim()
    .toLowerCase();
  if (
    normalized === "create" ||
    normalized === "migrate" ||
    normalized === "migration:create" ||
    normalized === "events:repair" ||
    Object.hasOwn(EVENT_ACTIONS, normalized)
  ) {
    return normalized as DbAction;
  }
  throw new Error(`Unsupported db action: ${value}`);
}

const DB_DRY_RUN_UNSUPPORTED_ERROR =
  "Database commands do not support dry-run; no database command was executed.";

function hasDryRunFlag(argv: string[]): boolean {
  return argv.some(
    (arg) => arg === "--dry-run" || arg.startsWith("--dry-run="),
  );
}

export function parseDbOptions(argv: string[]): DbOptions {
  if (hasDryRunFlag(argv)) {
    throw new Error(DB_DRY_RUN_UNSUPPORTED_ERROR);
  }
  const common = parseCommonOptions(argv);
  return {
    ...common,
    action: parseAction(readOption(argv, "action")),
    name: readOption(argv, "name") ?? common.database,
  };
}

export function resolveDbTarget(
  options: DbOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configPath = resolveConfigPath(options.config);
  validateEffectiveWranglerEnv(configPath, options.envName);
  if (options.action === "create") {
    return resolveD1CreateName({
      configPath,
      env,
      envName: options.envName,
      explicitDatabase: options.database,
      explicitName: options.name,
    });
  }
  return resolveD1DatabaseTarget(
    configPath,
    options.envName,
    options.name ?? options.database ?? readD1EnvOverride(env, options.envName),
  );
}

function migrationTargetFlag(target: DeployTarget): string {
  if (target === "local") return "--local";
  if (target === "cf") return "--remote";
  throw new Error("Demo target does not use D1.");
}

export function wranglerArgs(
  options: DbOptions,
  databaseTarget = resolveDbTarget(options),
): string[] {
  const base = ["d1"];
  if (options.action === "create") {
    return [...base, "create", databaseTarget, "--config", options.config];
  }
  if (Object.hasOwn(EVENT_ACTIONS, options.action)) {
    // One D1 query: multi-statement commands run in a single transaction.
    return [
      ...base,
      "execute",
      databaseTarget,
      "--config",
      options.config,
      migrationTargetFlag(options.target),
      "--json",
      "--command",
      EVENT_ACTIONS[options.action as EventAction].replace(/\s+/g, " "),
    ];
  }
  if (options.action === "migration:create") {
    return [
      ...base,
      "migrations",
      "create",
      databaseTarget,
      "--config",
      options.config,
    ];
  }
  return [
    ...base,
    "migrations",
    "apply",
    databaseTarget,
    "--config",
    options.config,
    migrationTargetFlag(options.target),
  ];
}

const executeFile = promisify(execFile);

interface RepairQueryResult {
  success?: boolean;
  results?: Record<string, unknown>[];
}

async function repairQuery(
  options: DbOptions,
  databaseTarget: string,
  sql: string,
): Promise<Record<string, unknown>> {
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    resolveConfigPath(options.config),
    options.envName,
  );
  const { stdout } = await executeFile(
    process.execPath,
    [
      localCli(ROOT_DIR, "wrangler", "bin/wrangler.js"),
      "d1",
      "execute",
      databaseTarget,
      "--config",
      options.config,
      migrationTargetFlag(options.target),
      ...(effectiveEnvName ? ["--env", effectiveEnvName] : []),
      "--json",
      "--command",
      sql,
    ],
    {
      cwd: ROOT_DIR,
      env: targetEnv(options.target, {
        envName: effectiveEnvName,
        syncEnv: true,
      }),
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  const results = JSON.parse(stdout) as RepairQueryResult[];
  if (
    !Array.isArray(results) ||
    !results.length ||
    results.some((result) => result.success !== true)
  )
    throw new Error("Invalid repair query result");
  const row = results.filter((result) => result.results?.length).at(-1)
    ?.results?.[0];
  if (!row) throw new Error("Missing repair summary");
  return row;
}

/** Each command is an atomic bounded batch. No manual DROP or ledger writes. */
async function repairEvents(
  runtime: DbRuntime,
  options: DbOptions,
  databaseTarget: string,
): Promise<void> {
  const legacy = LEGACY_FENCED_TABLES.map((name) => "'" + name + "'").join(",");
  const objects = await repairQuery(
    options,
    databaseTarget,
    `SELECT
    (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN (${legacy})) AS legacy,
    (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('events','event_names')) AS m3`,
  );
  if (objects.m3 !== 2)
    throw new Error(
      "M3 schema is not installed; run the standard migration first.",
    );
  if (objects.legacy === 0) {
    runtime.rlog.info("No legacy event tables; repair is not needed.");
    return;
  }
  if (objects.legacy !== LEGACY_FENCED_TABLES.length)
    throw new Error("Incomplete legacy schema; refusing repair.");
  const maxBatches = 1000;
  let copied = 0;
  for (let batch = 1; batch <= maxBatches; batch++) {
    const row = await repairQuery(
      options,
      databaseTarget,
      legacyRepairStatements()
        .map((s) => s.sql)
        .join(";\n"),
    );
    if (
      typeof row.copied !== "number" ||
      !Number.isSafeInteger(row.copied) ||
      ![0, 1].includes(Number(row.pending_events)) ||
      ![0, 1].includes(Number(row.pending_names))
    )
      throw new Error("Invalid repair progress");
    copied += row.copied;
    runtime.rlog.info(
      `Repair batch ${batch}: ${row.copied} events copied (${copied} total).`,
    );
    if (!row.pending_events && !row.pending_names) {
      for (let page = 1; page <= maxBatches; page++) {
        const proof = await repairQuery(
          options,
          databaseTarget,
          legacyVerificationStatements()
            .map((s) => s.sql)
            .join(";\n"),
        );
        if (proof.cursor === null) {
          runtime.rlog.success(
            `Event repair complete: ${copied} events copied; cleanup remains a scheduled task.`,
          );
          return;
        }
        if (
          typeof proof.cursor !== "number" ||
          !Number.isSafeInteger(proof.cursor)
        )
          throw new Error("Invalid verification progress");
        runtime.rlog.info(
          `Verification page ${page}: legacy event_pk ${proof.cursor}.`,
        );
      }
      throw new Error(
        "Verification batch limit reached; rerun events:repair to resume.",
      );
    }
  }
  throw new Error("Repair batch limit reached; rerun events:repair to resume.");
}

export function assertDbEnvironment(
  options: DbOptions,
  argv: string[],
  runtime: Pick<DbRuntime, "assertEnvironment">,
): void {
  // Interactive remote database maintenance is intentionally explicit:
  // don't turn the default Cloudflare target into an accidental local mutation.
  const explicitTarget = readOption(argv, "target")?.trim().toLowerCase();
  if (
    options.target === "cf" &&
    !detectExecutionEnvironment().isCloudflare &&
    explicitTarget !== "cf" &&
    explicitTarget !== "cloudflare"
  ) {
    throw new Error(
      "Refusing to run remote D1 command locally without explicit --target cf.",
    );
  }
  runtime.assertEnvironment(options, {
    readOnly: READ_ONLY_DB_ACTIONS.has(options.action),
  });
}

export async function runDbAction(
  runtime: DbRuntime,
  options: DbOptions,
  databaseTarget: string,
  argv: string[] = [],
): Promise<void> {
  if (options.dryRun || hasDryRunFlag(argv)) {
    throw new Error(DB_DRY_RUN_UNSUPPORTED_ERROR);
  }
  if (options.target === "demo") {
    throw new Error("db commands do not support target=demo.");
  }
  const { effectiveEnvName } = validateEffectiveWranglerEnv(
    resolveConfigPath(options.config),
    options.envName,
  );
  if (options.action === "events:repair")
    return repairEvents(runtime, options, databaseTarget);
  const interactive =
    Boolean(process.stdin.isTTY) &&
    options.target === "cf" &&
    !detectExecutionEnvironment().isCloudflare &&
    (options.action === "migrate" || options.action === "create");
  await runtime.runCommand(
    process.execPath,
    [
      localCli(ROOT_DIR, "wrangler", "bin/wrangler.js"),
      ...wranglerArgs(options, databaseTarget),
      ...(effectiveEnvName ? ["--env", effectiveEnvName] : []),
    ],
    targetEnv(options.target, { envName: effectiveEnvName, syncEnv: true }),
    ROOT_DIR,
    undefined,
    { interactive },
  );
}

async function main(runtime: DbRuntime): Promise<void> {
  const argv = process.argv.slice(2);
  const options = parseDbOptions(argv);
  const startedAt = Date.now();
  const stages: StageResult[] = [];

  runtime.logHeader(options);
  runtime.rlog.info(`Action: ${options.action}`);
  assertDbEnvironment(options, argv, runtime);
  const databaseTarget = resolveDbTarget(options);
  runtime.rlog.info(`Database: ${databaseTarget}`);

  stages.push(
    await runtime.runStage(1, 1, "Running database command", () =>
      runDbAction(runtime, options, databaseTarget, argv),
    ),
  );
  runtime.logSummary(stages, startedAt);
  runtime.rlog.success("InsightFlare database command completed successfully.");
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const runtime = createRuntime("db", "Database");
  main(runtime).catch((error: unknown) => {
    runtime.rlog.log();
    runtime.rlog.error("InsightFlare database command failed");
    runtime.rlog.error(error instanceof Error ? error.message : String(error));
    runtime.rlog.error(`Full log: ${runtime.logFilePath}`);
    process.exitCode = 1;
  });
}

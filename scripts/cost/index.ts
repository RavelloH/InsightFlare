#!/usr/bin/env tsx
/**
 * What the write path costs on Workers Paid. See `pnpm cost help`.
 * Reads Cloudflare's usage data only; it changes nothing in the account.
 */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";

import { collect, defaultWindow } from "./collect";
import { applyWhatIf, parseSnapshot, type Usage, type WhatIf } from "./model";
import { type Resource, RESOURCES } from "./pricing";
import {
  compareReport,
  costReport,
  forecastReport,
  priceReport,
} from "./report";

const HELP = `Usage: pnpm cost <command>

  collect --out <file>       Measure a window and save it (default: last 24 full hours)
      --from, --to <ISO>     Full UTC hours, at most seven days ago
      --script, --database   Worker and D1 names (default: insightflare)
  report <file>              Cost by resource and step, and the monthly bill
  compare <before> <after>   Two windows, per day and per 1,000 records
  forecast <file> [--growth 1,5,20]
  whatif <file>              Price a change before building it
      --no-invocation-logs   Cloudflare's own log event per call is switched off
      --log-sample <0-1>     Share of the Worker's own log records that is kept
      --records-per-request <n>, --records-per-do-call <n>
      --d1-rows-saved <n>    D1 rows no longer written in this window
  price <resource=amount>... Price any usage, for example from a bill
      ${RESOURCES.join(", ")}

collect needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN with read access to
Account Analytics, Workers Scripts, Workers Observability and D1. The Worker's logs
must have been on for the whole window. It takes a few minutes, because the log API
limits how much it scans.
`;

const read = (file: string | undefined) => {
  if (!file) throw new Error("A snapshot file is required");
  return parseSnapshot(readFileSync(file, "utf8"));
};
const amount = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!value.trim() || !Number.isFinite(parsed))
    throw new Error(`${name} needs a number`);
  return parsed;
};
const time = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error(`${name} needs an ISO time`);
  return parsed;
};
const env = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export async function run(argv: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      script: { type: "string", default: "insightflare" },
      database: { type: "string", default: "insightflare" },
      growth: { type: "string", default: "1,2,5,10,50" },
      "no-invocation-logs": { type: "boolean" },
      "log-sample": { type: "string" },
      "records-per-request": { type: "string" },
      "records-per-do-call": { type: "string" },
      "d1-rows-saved": { type: "string" },
    },
  });
  const [command, ...files] = positionals;
  switch (command) {
    case "collect": {
      if (!values.out) throw new Error("--out is required");
      const window = defaultWindow();
      const snapshot = await collect({
        accountId: env("CLOUDFLARE_ACCOUNT_ID"),
        token: env("CLOUDFLARE_API_TOKEN"),
        script: values.script,
        database: values.database,
        from: time(values.from, "--from") ?? window.from,
        to: time(values.to, "--to") ?? window.to,
      });
      writeFileSync(values.out, `${JSON.stringify(snapshot, null, 2)}\n`);
      return costReport(snapshot);
    }
    case "report":
      return costReport(read(files[0]));
    case "compare":
      return compareReport(read(files[0]), read(files[1]));
    case "forecast": {
      const growths = values.growth
        .split(",")
        .map((value) => amount(value, "--growth")!);
      if (growths.some((growth) => growth < 0))
        throw new Error("--growth cannot be negative");
      return `${forecastReport(read(files[0]), growths)}\n`;
    }
    case "whatif": {
      const before = read(files[0]);
      const change: WhatIf = {
        noInvocationLogs: values["no-invocation-logs"],
        logSample: amount(values["log-sample"], "--log-sample"),
        recordsPerRequest: amount(
          values["records-per-request"],
          "--records-per-request",
        ),
        recordsPerDoCall: amount(
          values["records-per-do-call"],
          "--records-per-do-call",
        ),
        d1RowsSaved: amount(values["d1-rows-saved"], "--d1-rows-saved"),
      };
      return compareReport(before, applyWhatIf(before, change));
    }
    case "price": {
      const usage: Usage = {};
      for (const pair of files) {
        const [name, value] = pair.split("=");
        if (!RESOURCES.includes(name as Resource))
          throw new Error(`Unknown resource: ${name}`);
        usage[name as Resource] = amount(value, name!)!;
      }
      return priceReport(usage);
    }
    case undefined:
    case "help":
      return HELP;
    default:
      throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  }
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("scripts/cost/index.ts"))
  run(process.argv.slice(2)).then(
    (output) => process.stdout.write(output),
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );

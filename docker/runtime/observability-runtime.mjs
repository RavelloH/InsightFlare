// What the container says about itself once a minute, for the table "runtime".
import { readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

import { processors } from "./readers.mjs";

const PAGE = 4_096;
const TICK_MS = 10;

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const bytes = (text) => {
  const value = Number(text?.trim());
  // Version 1 of cgroups writes a huge number when there is no limit.
  return text?.trim() && value < 2 ** 50 ? value : null;
};
const sizeOf = (file) => {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
};

/** Which of the programs a process belongs to, by its command line. */
function programOf(command) {
  const words = command.split("\0");
  if (/(?:^|\/)workerd$/.test(words[0])) return "workerd";
  if (words.some((word) => word.endsWith("/sqlite-service.mjs")))
    return "database";
  if (words.some((word) => /\/observability(?:-queries)?\.mjs$/.test(word)))
    return "observability";
  return null;
}

/** Time and memory that each program has used, over all of its processes. */
export function programs(proc = "/proc") {
  const found = {};
  for (const id of readdirSync(proc)) {
    if (!/^\d+$/.test(id)) continue;
    const program = programOf(read(path.join(proc, id, "cmdline")) ?? "");
    const stat = read(path.join(proc, id, "stat"));
    if (!program || !stat) continue;
    // The name in parentheses may hold anything.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const entry = (found[program] ??= { cpu: new Map(), memory: 0 });
    entry.cpu.set(id, (Number(fields[11]) + Number(fields[12])) * TICK_MS);
    // Node is there several times: what they share must count once.
    const shared = /^Pss:\s+(\d+) kB/m.exec(
      read(path.join(proc, id, "smaps_rollup")) ?? "",
    );
    entry.memory += shared
      ? Number(shared[1]) * 1_024
      : Number(fields[21]) * PAGE;
  }
  return found;
}

/** Of the database service, since it was asked before. */
export const databaseStatistics = (socketPath) =>
  new Promise((resolve) => {
    http
      .get({ socketPath, path: "/statistics", timeout: 2_000 }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", () => resolve({}));
        response.on("end", () => {
          try {
            resolve(
              response.statusCode === 200
                ? JSON.parse(Buffer.concat(chunks).toString())
                : {},
            );
          } catch {
            resolve({});
          }
        });
      })
      .on("timeout", function () {
        this.destroy();
      })
      .on("error", () => resolve({}));
  });

/**
 * @param {{ data: string, database: string, databaseSocket: string }} options
 * @returns {() => Promise<object>} gives values for the columns of "runtime"
 */
export function sampler({ data, database, databaseSocket }) {
  let before = programs();
  let since = process.hrtime.bigint();
  return async () => {
    const statistics = await databaseStatistics(databaseSocket);
    const row = { ...statistics };
    const now = programs();
    for (const name of ["workerd", "database", "observability"]) {
      if (!now[name]) continue;
      let cpu = 0;
      // A process that is new has used all of its time since then. One that
      // has ended takes its last moments with it.
      for (const [id, used] of now[name].cpu)
        cpu += Math.max(0, used - (before[name]?.cpu.get(id) ?? 0));
      row[`${name}CpuMs`] = cpu;
      row[`${name}MemoryBytes`] = now[name].memory;
    }
    before = now;
    const time = process.hrtime.bigint();
    row.intervalMs = Number((time - since) / 1_000_000n);
    since = time;

    const v2 = "/sys/fs/cgroup/memory.";
    const v1 = "/sys/fs/cgroup/memory/memory.";
    row.memoryBytes = bytes(
      read(`${v2}current`) ?? read(`${v1}usage_in_bytes`),
    );
    row.memoryLimitBytes = bytes(
      (read(`${v2}max`) ?? read(`${v1}limit_in_bytes`))?.replace("max", ""),
    );
    row.processors = processors();
    row.mainDatabaseBytes = sizeOf(database);
    row.mainWalBytes = sizeOf(`${database}-wal`);
    try {
      const { bavail, bsize } = statfsSync(data);
      row.volumeFreeBytes = bavail * bsize;
    } catch {
      // Stays unknown.
    }
    return row;
  };
}

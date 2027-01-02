// What the parts of the container agree on about the volume: who uses it, how
// to read all its databases as they are at one moment, and how a restore
// replaces its content.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { OBSERVABILITY } from "./observability-schema.mjs";

export const DATABASE = "insightflare.sqlite";
export const BACKUPS = "backups";
/** What a backup holds and a restore replaces. */
export const CONTENT = [
  DATABASE,
  "objects",
  "kv",
  "secrets.json",
  "first-password.txt",
];
/** Work that did not get to its end; removed at the next start. */
export const UNFINISHED = "unfinished-";
/** What a restore replaced. */
export const REPLACED = "replaced-";
/** Left free, because the application loses visits on a full disk. */
export const RESERVE_BYTES = 256 * 2 ** 20;

/** Where the socket of the database and the configuration of workerd are. */
export const runDirectory = () =>
  process.env.INSIGHTFLARE_RUN_DIR || path.join(os.tmpdir(), "insightflare");
export const WORKERD_CONFIG = "config.capnp";

const held = new Set();
const RESTORE_NOTE = "restore.json";
// Not in a backup, but what was observed belongs to the data it was observed
// with: another instance must not show it.
const ALONGSIDE = [`${DATABASE}-wal`, `${DATABASE}-shm`, OBSERVABILITY];
const pause = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const megabytes = (bytes) =>
  `${Math.ceil(bytes / 2 ** 20).toLocaleString("en")} MB`;

export const stamp = (date = new Date()) =>
  date.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

/** A name for what is replaced now; sorts after the ones before it. */
export function newReplacedName(data) {
  const name = `${REPLACED}${stamp()}`;
  let count = 1;
  while (existsSync(path.join(data, count > 1 ? `${name}-${count}` : name)))
    count += 1;
  return count > 1 ? `${name}-${count}` : name;
}

export function freeBytes(directory) {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize;
}

/** Tells whether a secret is the one of a volume, without giving it away. */
export const secretFingerprint = (secret) =>
  createHash("sha256")
    .update(`insightflare:volume:${secret}`)
    .digest("hex")
    .slice(0, 32);

/**
 * One process may use the volume: the application, a restore, or a backup while
 * the application is stopped. The lock goes with the process, and also holds
 * between containers.
 * @returns {{ release: () => void } | null} null while somebody else has it
 */
export function lockVolume(data, waitMs = 0) {
  const db = new DatabaseSync(path.join(data, "lock"), { timeout: waitMs });
  try {
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    // A database that nothing refers to is closed, and its lock with it.
    held.add(db);
    return {
      release: () => {
        held.delete(db);
        db.close();
      },
    };
  } catch (error) {
    db.close();
    if ((error.errcode & 255) === 5) return null;
    throw error;
  }
}

/** The databases and what lies beside them, without SQLite's own side files. */
export function filesOf(data) {
  const names = [];
  for (const top of ["objects", "kv"]) {
    if (!existsSync(path.join(data, top))) continue;
    for (const entry of readdirSync(path.join(data, top), {
      recursive: true,
      withFileTypes: true,
    }))
      if (entry.isFile() && !/\.sqlite-(?:wal|shm|journal)$/.test(entry.name))
        names.push(
          path.relative(data, path.join(entry.parentPath, entry.name)),
        );
  }
  return [...names, DATABASE];
}

/** The workerd of this container: another one may run on a shared machine. */
function findWorkerd() {
  const config = path.join(runDirectory(), WORKERD_CONFIG);
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (path.basename(command[0]) === "workerd" && command.includes(config))
        return Number(pid);
    } catch {
      // It has just ended.
    }
  return null;
}

const standsStill = (pid) =>
  readdirSync(`/proc/${pid}/task`).every((thread) =>
    /\) [Tt] /.test(readFileSync(`/proc/${pid}/task/${thread}/stat`, "utf8")),
  );

/**
 * Opens everything in the volume as it is at one moment, while the application
 * runs. The Durable Objects count what they have handed to the main database,
 * and the main database counts it too: copies from different moments would drop
 * new visits after a restore, or refuse them.
 *
 * workerd is paused for the moment it takes to begin a read in each database.
 * It uses SQLite in WAL mode like the main database does, so that each read
 * keeps seeing that moment while the application writes on. A restore then finds
 * what a power cut at that moment would have left.
 */
export function openMoment(data) {
  const databases = new Map();
  const others = new Map();
  const identity = (name) => {
    const { dev, ino } = statSync(path.join(data, name));
    return `${dev}:${ino}`;
  };
  const closeAll = () => {
    for (const { db } of databases.values()) db.close();
    for (const fd of others.values()) closeSync(fd);
  };
  const open = (name) => {
    const db = new DatabaseSync(path.join(data, name), {
      readOnly: true,
      timeout: 0,
    });
    const entry = { db, id: identity(name) };
    databases.set(name, entry);
    // Reads the schema now, which would take longer in the pause.
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    return entry;
  };
  const begin = (names) => {
    for (const name of names) {
      if (!name.endsWith(".sqlite")) {
        // A descriptor still reads a file that is deleted later.
        others.set(name, openSync(path.join(data, name), "r"));
        continue;
      }
      let entry = databases.get(name);
      if (entry && entry.id !== identity(name)) {
        entry.db.close();
        entry = null;
      }
      entry ??= open(name);
      entry.db.exec("BEGIN");
      entry.db.prepare("SELECT count(*) FROM sqlite_schema").get();
    }
    for (const [name, { db }] of databases)
      if (!names.includes(name)) {
        db.close();
        databases.delete(name);
      }
  };

  for (let attempt = 1; ; attempt += 1) {
    const pid = findWorkerd();
    let pausedMs = 0;
    try {
      if (!pid)
        throw new Error(
          "the application is restarting, or runs in another container (then use docker compose exec)",
        );
      for (const name of filesOf(data))
        if (name.endsWith(".sqlite") && !databases.has(name)) open(name);
      // Should this process be killed in the pause, its end of the pipe closes
      // and workerd goes on. Should it be stuck, workerd goes on after 5 s.
      const guard = spawn("bash", ["-c", `read -rt 5; kill -CONT ${pid}`], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      const started = performance.now();
      try {
        process.kill(pid, "SIGSTOP");
        while (!standsStill(pid)) {
          if (performance.now() - started > 1_000)
            throw new Error("workerd did not pause");
          pause(0.2);
        }
        begin(filesOf(data));
      } finally {
        process.kill(pid, "SIGCONT");
        pausedMs = performance.now() - started;
        guard.kill();
      }
      // The guard has long ended the pause: nothing above is from one moment.
      if (pausedMs > 4_000) throw new Error("the pause took too long");
      return {
        names: [...others.keys(), ...databases.keys()],
        databases,
        others,
        pausedMs,
        close: closeAll,
      };
    } catch (error) {
      closeAll();
      databases.clear();
      others.clear();
      // A database that workerd is just opening, for example.
      if (attempt >= 20)
        throw new Error(
          `The volume could not be read at one moment: ${error.message}`,
          { cause: error },
        );
      pause(Math.min(100 * attempt, 1_000));
    }
  }
}

/** Writes everything that is still in write-ahead logs into the databases. */
export function settle(data) {
  const names = filesOf(data);
  for (const name of names) {
    if (!name.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(path.join(data, name), { timeout: 0 });
    try {
      const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (busy) throw new Error(`${name} is in use`);
    } finally {
      db.close();
    }
  }
  return names;
}

/** @throws when SQLite finds damage */
export function checkDatabase(file, name) {
  let answer;
  try {
    const db = new DatabaseSync(file);
    try {
      answer = Object.values(db.prepare("PRAGMA quick_check(1)").get())[0];
    } finally {
      db.close();
    }
  } catch (error) {
    answer = error.message;
  }
  if (answer !== "ok") throw new Error(`${name} is damaged: ${answer}`);
}

/**
 * Runs tar with one of its ends open to this process.
 * @returns {{ child: import("node:child_process").ChildProcess, finished: Promise<string | null> }}
 *   `finished` gives the first complaint, or null when all went well.
 */
export function runTar(args) {
  const child = spawn("tar", args, { stdio: "pipe" });
  // Whoever reads or writes learns from `finished` why it ended early.
  child.stdin.on("error", () => {});
  let words = "";
  child.stderr.on("data", (chunk) => (words += chunk));
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      resolve(
        code === 0 ? null : words.split("\n")[0] || `tar ended (${code})`,
      ),
    );
  });
  return { child, finished };
}

/** Waits until a file, or the names in a directory, are on the disk. */
export function sync(target) {
  const fd = openSync(target, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Waits until a directory and all below it are on the disk. */
export function syncTree(directory) {
  for (const entry of readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  }))
    sync(path.join(entry.parentPath, entry.name));
  sync(directory);
}

/**
 * Puts the content of `from` in place and keeps the old content in `to`. Both
 * are directories of the volume, so that only names change. The note says how
 * far that has come: interrupted, it is completed at the next start.
 */
export function replaceContent(data, from, to) {
  writeNote(data, { step: "keep", from, to });
  completeRestore(data);
}

function writeNote(data, note) {
  const file = path.join(data, RESTORE_NOTE);
  writeFileSync(`${file}.new`, JSON.stringify(note), { flush: true });
  renameSync(`${file}.new`, file);
  sync(data);
}

/** @returns {boolean} whether there was something to complete */
export function completeRestore(data) {
  const file = path.join(data, RESTORE_NOTE);
  if (!existsSync(file)) return false;
  const note = JSON.parse(readFileSync(file, "utf8"));
  const from = path.join(data, note.from);
  const to = path.join(data, note.to);
  const move = (source, target) => {
    for (const name of [...CONTENT, ...ALONGSIDE])
      if (existsSync(path.join(source, name)))
        renameSync(path.join(source, name), path.join(target, name));
    sync(source);
    sync(target);
  };
  if (note.step === "keep" && !existsSync(from)) {
    // Somebody has deleted it, and nothing was moved for it yet.
    rmSync(file);
    return false;
  }
  if (note.step === "keep") {
    mkdirSync(to, { recursive: true });
    // Nothing new is in the volume yet, so what is there is old.
    move(data, to);
    writeNote(data, { ...note, step: "place" });
  }
  if (existsSync(from)) move(from, data);
  // Holds answers made from the old data.
  rmSync(path.join(data, "cache"), { recursive: true, force: true });
  rmSync(from, { recursive: true, force: true });
  // The volume was empty before.
  if (existsSync(to) && readdirSync(to).length === 0) rmdirSync(to);
  rmSync(file);
  sync(data);
  return true;
}

export function removeUnfinished(data) {
  for (const name of readdirSync(data))
    if (name.startsWith(UNFINISHED) || name === `${RESTORE_NOTE}.new`)
      rmSync(path.join(data, name), { recursive: true, force: true });
}

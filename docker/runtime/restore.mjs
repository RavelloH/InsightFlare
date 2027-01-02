#!/usr/bin/env node
// Replaces the content of the volume, while the application is stopped:
//   restore -             with a backup from the standard input
//   restore NAME          with a backup in backups/ on the volume
//   restore --check ...   only reads the backup and says whether it is good
//   restore --undo        with what the last restore replaced
import { once } from "node:events";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createZstdDecompress } from "node:zlib";

import { SUMMARY } from "./backup.mjs";
import {
  BACKUPS,
  checkDatabase,
  completeRestore,
  CONTENT,
  DATABASE,
  filesOf,
  freeBytes,
  lockVolume,
  megabytes,
  newReplacedName,
  removeUnfinished,
  replaceContent,
  REPLACED,
  RESERVE_BYTES,
  runTar,
  secretFingerprint,
  stamp,
  syncTree,
  UNFINISHED,
} from "./volume.mjs";

const data = path.resolve(process.env.INSIGHTFLARE_DATA_DIR || "/data");
const migrations = process.env.INSIGHTFLARE_MIGRATIONS_DIR || "/app/migrations";
const log = (text) => console.error(`[restore] ${text}`);
/** It has a few lines; more would only be held in memory. */
const MAX_SUMMARY_BYTES = 65_536;

/** Refuses a backup that this installation could not run with. */
function examine(summary) {
  if (
    summary.format !== 1 ||
    !existsSync(path.join(migrations, summary.migration))
  )
    throw new Error(
      `The backup was made by a newer version (it has ${summary.migration}). Use that version or a newer one.`,
    );
  const given = process.env.MAIN_SECRET?.trim();
  if (given && secretFingerprint(given) !== summary.secret.fingerprint)
    throw new Error(
      "MAIN_SECRET is not the one the backup was made with. Set that one, or remove the setting if the backup holds the secret.",
    );
  if (!given && !summary.secret.included)
    throw new Error(
      "The backup does not hold its secret. Set MAIN_SECRET to the value it was made with.",
    );
  const free = freeBytes(data) - RESERVE_BYTES;
  if (free < summary.bytes)
    throw new Error(
      `Not enough space on the volume: the backup needs ${megabytes(summary.bytes)}, and ${megabytes(Math.max(0, free))} can be used.`,
    );
  log(`The backup shows the volume as of ${summary.created}.`);
}

/** Hands the summary to `examine` before it lets anything reach the disk. */
function examineFirst() {
  let held = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, done) {
      if (!held) return done(null, chunk);
      held = Buffer.concat([held, chunk]);
      // One tar header: the name at 0, the size in octal digits at 124.
      if (held.length < 512) return done();
      const size = Number.parseInt(held.toString("latin1", 124, 136), 8);
      try {
        if (
          held.toString("latin1", 0, SUMMARY.length + 1) !== `${SUMMARY}\0` ||
          !(size <= MAX_SUMMARY_BYTES)
        )
          throw new Error("This is not a backup of InsightFlare.");
        if (held.length < 512 + size) return done();
        examine(JSON.parse(held.toString("utf8", 512, 512 + size)));
        const all = held;
        held = null;
        done(null, all);
      } catch (error) {
        done(error);
      }
    },
    flush(done) {
      done(held ? new Error("This is not a backup of InsightFlare.") : null);
    },
  });
}

/** Unpacks into a directory and checks that all of it has arrived. */
async function unpack(input, directory, signal) {
  const { child: tar, finished } = runTar([
    "--extract",
    "--no-same-owner",
    "--no-same-permissions",
    `--directory=${directory}`,
    "--file=-",
  ]);
  tar.stdout.resume();
  try {
    await pipeline(
      input,
      createZstdDecompress(),
      examineFirst(),
      // tar may end at the last entry, before the padding after it. Reads on,
      // because the checksum is at the very end.
      async (chunks) => {
        for await (const chunk of chunks)
          if (tar.stdin.writable && !tar.stdin.write(chunk))
            await Promise.race([
              once(tar.stdin, "drain").catch(() => {}),
              finished,
            ]);
        tar.stdin.end();
      },
      { signal },
    );
  } catch (error) {
    tar.kill();
    await finished;
    throw error.code?.startsWith("ZSTD_") || error.code === "Z_BUF_ERROR"
      ? new Error("The file is damaged, incomplete or not a backup.", {
          cause: error,
        })
      : error;
  }
  const complaint = await finished;
  if (complaint)
    throw new Error(`The backup could not be unpacked: ${complaint}`);
  const entries = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(directory, file);
    if (
      !(entry.isFile() || entry.isDirectory()) ||
      ![SUMMARY, ...CONTENT].includes(name.split(path.sep)[0])
    )
      throw new Error(`The backup has an unexpected entry: ${name}`);
  }
  const { files } = JSON.parse(
    readFileSync(path.join(directory, SUMMARY), "utf8"),
  );
  const found = entries.filter(
    (entry) =>
      entry.isFile() &&
      ![SUMMARY, "secrets.json", "first-password.txt"].includes(entry.name),
  ).length;
  if (found !== files || !existsSync(path.join(directory, DATABASE)))
    throw new Error(`The backup has ${found} files instead of ${files}.`);
}

async function restore(source, { check, signal }) {
  // Checking only needs room, so the application may run meanwhile.
  const lock = check ? null : lockVolume(data, 2_000);
  if (!check && !lock)
    throw new Error(
      "The application is running. Stop it first: docker compose stop",
    );
  try {
    if (!check) {
      completeRestore(data);
      removeUnfinished(data);
    }
    const fresh = `${UNFINISHED}restore-${stamp()}-${process.pid}`;
    const directory = path.join(data, fresh);
    let replacing = false;
    try {
      mkdirSync(directory, { mode: 0o700 });
      const input =
        source === "-"
          ? process.stdin
          : createReadStream(
              source.includes(path.sep)
                ? source
                : path.join(data, BACKUPS, source),
            );
      await unpack(input, directory, signal);
      // Not before each restore: these are the bytes that the backup command
      // has checked, and the application stands still meanwhile.
      if (check) {
        for (const name of filesOf(directory))
          if (name.endsWith(".sqlite"))
            checkDatabase(path.join(directory, name), name);
        return log("The backup is complete and can be restored here.");
      }
      syncTree(directory);
      replacing = true;
      replace(fresh, newReplacedName(data));
    } finally {
      // Once it replaces the old data, the next start may still need it.
      if (!replacing) rmSync(directory, { recursive: true, force: true });
    }
  } finally {
    lock?.release();
  }
}

function replace(from, to) {
  // From here on it is completed, now or at the next start.
  replaceContent(data, from, to);
  log("Done. Start the application again.");
  if (existsSync(path.join(data, to)))
    log(
      `What was there before is in ${path.join(data, to)}. "restore --undo" brings it back; delete it once you do not need it.`,
    );
}

function undo() {
  const lock = lockVolume(data, 2_000);
  if (!lock)
    throw new Error(
      "The application is running. Stop it first: docker compose stop",
    );
  try {
    completeRestore(data);
    const last = readdirSync(data)
      .filter((name) => name.startsWith(REPLACED))
      .sort()
      .at(-1);
    if (!last) throw new Error("No restore has replaced anything here.");
    replace(last, newReplacedName(data));
  } finally {
    lock.release();
  }
}

process.umask(0o077);
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => stop.abort(new Error("interrupted")));
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { check: { type: "boolean" }, undo: { type: "boolean" } },
  });
  if (positionals.length !== (values.undo ? 0 : 1))
    throw new Error("Use: restore [--check] - | NAME, or restore --undo");
  if (positionals[0] === "-" && process.stdin.isTTY)
    throw new Error("Send the backup into the command: restore - < FILE");
  if (values.undo) undo();
  else
    await restore(positionals[0], {
      check: values.check,
      signal: stop.signal,
    });
} catch (error) {
  // Node only says that something was aborted.
  log(`Failed: ${(stop.signal.reason ?? error).message}`);
  if (!existsSync(path.join(data, "restore.json")))
    log("The data on the volume was not changed.");
  process.exitCode = 1;
}

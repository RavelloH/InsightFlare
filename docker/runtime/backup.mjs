#!/usr/bin/env node
// Saves the volume into one file, also while the application runs:
//   backup                    to backups/ on the volume
//   backup -                  to the standard output
//   backup --without-secret   leaves out a secret that was made on the volume
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { backup as copyDatabase, DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { constants, createZstdCompress } from "node:zlib";

import {
  BACKUPS,
  checkDatabase,
  DATABASE,
  freeBytes,
  lockVolume,
  megabytes,
  openMoment,
  RESERVE_BYTES,
  runTar,
  settle,
  stamp,
  sync,
  UNFINISHED,
} from "./volume.mjs";

/** First in each backup, so that a restore can refuse it before unpacking. */
export const SUMMARY = "insightflare-backup.json";
const PAGES_PER_STEP = 4_096;

/**
 * @param {{
 *   data: string, name?: string, output?: NodeJS.WritableStream,
 *   withoutSecret?: boolean, locked?: boolean, signal?: AbortSignal,
 *   log?: (text: string) => void,
 * }} options Without an output, the file goes to backups/ under the name.
 *   `locked` says that the caller holds the volume and nothing is running.
 * @returns {Promise<{ file: string | null, bytes: number, secret: boolean }>}
 */
export async function saveVolume(options) {
  const { data, output, signal, log = console.log } = options;
  if (!existsSync(path.join(data, DATABASE)))
    throw new Error("The volume has no data yet.");
  const created = new Date();
  const name = options.name ?? `insightflare-${stamp(created)}`;
  const work = path.join(data, `${UNFINISHED}backup-${name}-${process.pid}`);
  const directory = path.join(data, BACKUPS);
  const file = output ? null : path.join(directory, `${name}.tar.zst`);
  if (file && existsSync(file)) throw new Error(`${file} exists already.`);

  const checkSpace = (needed = 0) => {
    const free = freeBytes(data) - RESERVE_BYTES;
    if (free < needed)
      throw new Error(
        `Not enough space on the volume: ${megabytes(Math.max(0, free))} can be used${needed ? `, ${megabytes(needed)} are needed for a copy of the databases` : ""}. ${megabytes(RESERVE_BYTES)} stay free for the application.`,
      );
  };

  const lock = options.locked ? null : lockVolume(data);
  const running = !options.locked && !lock;
  let moment;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    let names;
    let source;
    if (running) {
      moment = openMoment(data);
      log(
        `Read the volume as of ${created.toISOString()}; the application waited ${Math.ceil(moment.pausedMs)} ms.`,
      );
      // From here on the application goes first.
      os.setPriority(os.constants.priority.PRIORITY_LOW);
      names = moment.names;
      source = work;
      let size = 0;
      for (const { db } of moment.databases.values())
        size += db
          .prepare(
            "SELECT page_count * page_size AS size FROM pragma_page_count, pragma_page_size",
          )
          .get().size;
      checkSpace(size);
      for (const [name, fd] of moment.others) {
        mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
        await pipeline(
          createReadStream(null, { fd, autoClose: false }),
          createWriteStream(path.join(work, name)),
        );
      }
      for (const [name, { db }] of moment.databases) {
        const copy = path.join(work, name);
        mkdirSync(path.dirname(copy), { recursive: true });
        await copyDatabase(db, copy, {
          rate: PAGES_PER_STEP,
          progress: () => {
            signal?.throwIfAborted();
            checkSpace();
          },
        });
        db.close();
      }
      moment.databases.clear();
    } else {
      names = settle(data);
      source = data;
    }
    for (const name of names)
      if (name.endsWith(".sqlite"))
        checkDatabase(path.join(source, name), name);

    const secrets = JSON.parse(
      readFileSync(path.join(data, "secrets.json"), "utf8"),
    );
    if (options.withoutSecret) delete secrets.mainSecret;
    const secret = Boolean(secrets.mainSecret);
    writeFileSync(
      path.join(work, "secrets.json"),
      `${JSON.stringify(secrets)}\n`,
      { mode: 0o600 },
    );
    const own = ["secrets.json"];
    const db = new DatabaseSync(path.join(source, DATABASE), {
      readOnly: true,
    });
    const migration = db
      .prepare("SELECT name FROM d1_migrations ORDER BY name DESC LIMIT 1")
      .get()?.name;
    // Needed until somebody has signed in for the first time.
    const password = "first-password.txt";
    if (
      !db.prepare("SELECT 1 FROM users LIMIT 1").get() &&
      existsSync(path.join(data, password))
    ) {
      writeFileSync(
        path.join(work, password),
        readFileSync(path.join(data, password)),
        { mode: 0o600 },
      );
      own.push(password);
    }
    db.close();
    writeFileSync(
      path.join(work, SUMMARY),
      `${JSON.stringify({
        format: 1,
        created: created.toISOString(),
        migration,
        files: names.length,
        bytes: names.reduce(
          (sum, name) => sum + statSync(path.join(source, name)).size,
          0,
        ),
        secret: { fingerprint: secrets.fingerprint, included: secret },
      })}\n`,
    );

    const tar = runTar([
      "--create",
      "--format=gnu",
      "--owner=insightflare:0",
      "--group=insightflare:0",
      "--null",
      `--directory=${work}`,
      SUMMARY,
      ...own,
      `--directory=${source}`,
      "--files-from=-",
    ]);
    tar.child.stdin.end(names.join("\0"));
    let bytes = 0;
    const count = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        try {
          // Room on the volume only matters for what is written there.
          if (file) checkSpace();
          done(null, chunk);
        } catch (error) {
          done(error);
        }
      },
    });
    const partial = path.join(work, "backup");
    await pipeline(
      tar.child.stdout,
      createZstdCompress({
        params: {
          [constants.ZSTD_c_compressionLevel]: 3,
          // Finds a damaged file when it is read again.
          [constants.ZSTD_c_checksumFlag]: 1,
        },
      }),
      count,
      output ?? createWriteStream(partial, { mode: 0o600, flush: true }),
      { signal },
    );
    const complaint = await tar.finished;
    if (complaint) throw new Error(complaint);
    if (file) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      renameSync(partial, file);
      sync(directory);
    }
    return { file, bytes, secret };
  } finally {
    moment?.close();
    rmSync(work, { recursive: true, force: true });
    lock?.release();
  }
}

if (import.meta.main) {
  const data = path.resolve(process.env.INSIGHTFLARE_DATA_DIR || "/data");
  // As in start.mjs; "docker exec" may bring none at all.
  process.umask(0o077);
  // The standard output may be the backup itself.
  const log = (text) => console.error(`[backup] ${text}`);
  // Ends the work in the ordinary way, so that nothing is left behind.
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => stop.abort(new Error("interrupted")));
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { "without-secret": { type: "boolean" } },
    });
    if (positionals.length > 1 || (positionals[0] ?? "-") !== "-")
      throw new Error("Use: backup [-] [--without-secret]");
    const output = positionals[0] === "-" ? process.stdout : undefined;
    if (output?.isTTY)
      throw new Error("Send the backup into a file: backup - > FILE");
    const started = performance.now();
    const { file, bytes, secret } = await saveVolume({
      data,
      output,
      withoutSecret: values["without-secret"],
      signal: stop.signal,
      log,
    });
    log(
      `Saved ${megabytes(bytes)} in ${((performance.now() - started) / 1_000).toFixed(1)} s${file ? ` to ${file}. Copy it to another machine` : ""}.`,
    );
    log(
      secret
        ? "Keep the file private: it holds all data and the secret that signs sessions and API keys."
        : "Keep the file private: it holds all data. It does not hold MAIN_SECRET, which a restore needs: keep that elsewhere.",
    );
  } catch (error) {
    // Node only says that something was aborted.
    const { message } = stop.signal.reason ?? error;
    log(`Failed, and nothing was saved: ${message}`);
    process.exitCode = 1;
  }
}

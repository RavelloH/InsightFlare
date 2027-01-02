// Keeps what the application says about its requests and its work, in place of
// Cloudflare Analytics Engine. Only while INSIGHTFLARE_OBSERVABILITY is not off.
//
// It is a process of its own with a low priority, so that nothing that goes
// wrong here can reach collection, signing in or the main database. Data points
// wait in memory for a second at most and then go into the file of their day.
// When there are too many, ordinary ones are dropped first and counted.
//
// Each table has a file for each day, and more than one when a day brings a
// lot. Old ones are deleted as a whole: that is quick and gives the space back.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { sampler } from "./observability-runtime.mjs";
import {
  createTable,
  DATASETS,
  dayOf,
  fileName,
  insertInto,
  parseFileName,
  rowOf,
  RUNTIME_COLUMNS,
} from "./observability-schema.mjs";

const MB = 2 ** 20;
const DAY_MS = 86_400_000;
const COMMIT_MS = 1_000;
const COMMIT_ROWS = 1_000;
/** Rows and bytes that may wait. Errors have room of their own. */
const ROOM = {
  ordinary: { rows: 20_000, bytes: 16 * MB },
  errors: { rows: 2_000, bytes: 4 * MB },
};
// What the binding lets wait, 5 million characters, of three bytes each.
const MAX_BODY = 16 * MB;
/** With less than this, the main database needs the rest. */
const MIN_FREE = 512 * MB;
const PAUSE_MS = 60_000;
const QUERY_MS = 30_000;
const MAX_QUESTIONS = 60;
/** It takes about 150 MB while it is there. */
const READER_IDLE_MS = 15_000;
const DAMAGED = "damaged-";

/**
 * The files of one directory, and the rows that wait for them.
 * @param {{ directory: string, level: { bytes: number, days: object },
 *   now?: () => number, minFree?: number }} options
 */
export function openStore({
  directory,
  level,
  now = Date.now,
  minFree = MIN_FREE,
}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // So that the newest file is never all there is.
  const maxPart = Math.min(256 * MB, Math.floor(level.bytes / 8));
  const open = new Map();
  const queue = { ordinary: [], errors: [] };
  const waiting = { ordinary: 0, errors: 0 };
  const dropped = { ordinary: 0, errors: 0 };
  const state = {
    received: 0,
    stored: 0,
    lastStoredAt: null,
    commitMaxMs: 0,
    pausedUntil: 0,
    pause: null,
    error: null,
    bytes: 0,
  };
  const messages = new Map();

  /** Each message at most every ten minutes: a full disk has no room for it. */
  function say(message) {
    if (now() - (messages.get(message) ?? -Infinity) < 600_000) return;
    messages.set(message, now());
    console.error(`[observability] ${message}`);
  }

  const files = () =>
    readdirSync(directory)
      .map(parseFileName)
      .filter(Boolean)
      .sort((a, b) =>
        a.day === b.day ? a.part - b.part : a.day < b.day ? -1 : 1,
      );

  function close(key) {
    const entry = open.get(key);
    open.delete(key);
    try {
      entry?.db.close();
    } catch {
      // It is given up anyway.
    }
  }

  function setAside(name) {
    const parsed = parseFileName(name);
    if (!parsed) return;
    for (const [key, entry] of open) if (entry.name === name) close(key);
    say(`${name} is damaged and was set aside`);
    try {
      renameSync(
        path.join(directory, name),
        path.join(directory, `${DAMAGED}${name}`),
      );
    } catch {
      // Another question has found the same.
    }
    for (const end of ["-wal", "-shm"])
      rmSync(path.join(directory, name + end), { force: true });
  }

  function target(dataset, day) {
    const key = `${dataset}-${day}`;
    const entry = open.get(key);
    if (entry && entry.size < maxPart) return entry;
    if (entry) close(key);
    let part = 1;
    for (const file of readdirSync(directory)) {
      const found = parseFileName(file.replace(DAMAGED, ""));
      if (found?.dataset !== dataset || found.day !== day) continue;
      const full =
        file.startsWith(DAMAGED) ||
        statSync(path.join(directory, file)).size >= maxPart;
      part = Math.max(part, found.part + (full ? 1 : 0));
    }
    const name = fileName(dataset, day, part);
    const db = new DatabaseSync(path.join(directory, name), {
      timeout: 1_000,
    });
    try {
      // NORMAL: a commit does not wait for the disk. A power cut can take the
      // last ones, but not damage the file.
      db.exec(
        `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -2048; PRAGMA journal_size_limit = 4194304; ${createTable(dataset)}`,
      );
      const fresh = { name, db, insert: db.prepare(insertInto(dataset)) };
      const pages = db.prepare("PRAGMA page_count");
      fresh.measure = () => (fresh.size = pages.get().page_count * 4_096);
      fresh.measure();
      open.set(key, fresh);
      return fresh;
    } catch (error) {
      db.close();
      if (isDamage(error)) setAside(name);
      throw error;
    }
  }

  const isDamage = (error) => [11, 26].includes(error.errcode & 255);

  function pauseFor(reason, error) {
    state.pausedUntil = now() + PAUSE_MS;
    state.pause = reason;
    say(
      `paused (${reason}${error ? `: ${error.message}` : ""}); collection goes on`,
    );
    // What is open may hold a transaction that failed.
    for (const key of [...open.keys()]) close(key);
  }

  function push(dataset, at, values, kind, size) {
    state.received += 1;
    const room = ROOM[kind];
    if (queue[kind].length >= room.rows || waiting[kind] + size > room.bytes) {
      dropped[kind] += 1;
      return;
    }
    waiting[kind] += size;
    queue[kind].push({ dataset, at, values, size });
  }

  /** Stores up to `COMMIT_ROWS`, errors first. Returns whether more wait. */
  function commit() {
    const kind = queue.errors.length > 0 ? "errors" : "ordinary";
    if (queue[kind].length === 0) return false;
    if (now() < state.pausedUntil) return false;
    state.pause = null;
    try {
      const { bavail, bsize } = statfsSync(directory);
      if (bavail * bsize < minFree) {
        pauseFor("low_space");
        return false;
      }
    } catch (error) {
      pauseFor("unavailable", error);
      return false;
    }
    const batch = queue[kind].splice(0, COMMIT_ROWS);
    for (const { size } of batch) waiting[kind] -= size;
    const started = performance.now();
    const groups = Map.groupBy(
      batch,
      ({ dataset, at }) => `${dataset}-${dayOf(at)}`,
    );
    for (const rows of groups.values()) {
      const [{ dataset, at }] = rows;
      let entry;
      try {
        entry = target(dataset, dayOf(at));
        entry.db.exec("BEGIN IMMEDIATE");
        for (const row of rows) entry.insert.run(row.at, ...row.values);
        entry.db.exec("COMMIT");
        entry.measure();
        state.stored += rows.length;
        state.lastStoredAt = now();
        state.error = null;
      } catch (error) {
        dropped[kind] += rows.length;
        state.error = String(error.message).slice(0, 200);
        if (isDamage(error)) {
          if (entry) setAside(entry.name);
          continue;
        }
        pauseFor(
          (error.errcode & 255) === 13 ? "disk_full" : "write_failed",
          error,
        );
      }
    }
    state.commitMaxMs = Math.max(
      state.commitMaxMs,
      performance.now() - started,
    );
    return queue.errors.length + queue.ordinary.length > 0;
  }

  /** Deletes what is too old, then the oldest until the rest fits. */
  function tidy() {
    const today = dayOf(now());
    // Data points of yesterday can still arrive for a moment after midnight.
    // Closing takes the log of SQLite away, so it comes before the sizes.
    for (const [key, { name }] of open) {
      const { day } = parseFileName(name);
      if (day < today && now() % DAY_MS > 600_000) close(key);
    }
    const all = [];
    for (const file of readdirSync(directory)) {
      const found = parseFileName(
        file.replace(DAMAGED, "").replace(/-(?:wal|shm)$/, ""),
      );
      if (!found) continue;
      let size = 0;
      try {
        size = statSync(path.join(directory, file)).size;
      } catch {
        continue;
      }
      all.push({ ...found, file, size });
    }
    const isOpen = (name) => [...open.values()].some((e) => e.name === name);
    let bytes = all.reduce((sum, { size }) => sum + size, 0);
    const groups = [...Map.groupBy(all, ({ name }) => name).values()].sort(
      ([a], [b]) =>
        a.day === b.day ? a.part - b.part : a.day < b.day ? -1 : 1,
    );
    for (const group of groups) {
      const [{ name, dataset, day }] = group;
      const last = dayOf(now() - level.days[dataset] * DAY_MS);
      if (day >= last && bytes <= level.bytes) continue;
      if (isOpen(name)) continue;
      for (const { file, size } of group) {
        rmSync(path.join(directory, file), { force: true });
        bytes -= size;
      }
    }
    state.bytes = bytes;
  }

  return {
    state,
    dropped,
    push,
    commit,
    tidy,
    files,
    setAside,
    queued: () => queue.ordinary.length + queue.errors.length,
    oldestQueuedMs: () => {
      const first = [queue.ordinary[0], queue.errors[0]]
        .filter(Boolean)
        .map(({ at }) => at);
      return first.length ? Math.max(0, now() - Math.min(...first)) : 0;
    },
    damaged: () =>
      readdirSync(directory)
        .filter((name) => name.startsWith(DAMAGED))
        .map((name) => parseFileName(name.slice(DAMAGED.length)))
        .filter(Boolean)
        .map(({ dataset, day }) => ({ dataset, day })),
    close: () => {
      for (const key of [...open.keys()]) close(key);
    },
  };
}

/** Puts the lines that observability-binding.mjs sends into the queue. */
export function takeLines(store, body, now = Date.now()) {
  for (const line of body.split("\n")) {
    if (!line) continue;
    try {
      const [dataset, at, point] = JSON.parse(line);
      const values = rowOf(dataset, point);
      if (!values) continue;
      const failed =
        dataset === "invocations" &&
        (point.blobs[5] === "failure" || point.blobs[11] !== "");
      store.push(
        dataset,
        // The time decides the file, so it must be one of now.
        Math.abs(now - at) < 3_600_000 ? Math.trunc(at) : now,
        values,
        failed ? "errors" : "ordinary",
        line.length * 2,
      );
    } catch {
      // One line that cannot be read is no reason to lose the others.
    }
  }
}

/** One process that reads, as long as somebody asks. */
function openReader(store, directory) {
  const waiting = [];
  let child = null;
  // A child is connected before it listens.
  let ready = false;
  let job = null;
  let idle = null;

  function finish(result) {
    const done = job;
    job = null;
    if (!done) return;
    clearTimeout(done.timer);
    done.resolve(result);
  }
  function start() {
    child = fork(
      fileURLToPath(new URL("observability-queries.mjs", import.meta.url)),
      ["--reader"],
      { execArgv: ["--max-old-space-size=192"] },
    );
    const mine = child;
    ready = false;
    mine.on("message", (message) => {
      if (message === "ready") {
        if (child === mine) ready = true;
      } else {
        for (const name of message.damaged) store.setAside(name);
        finish(
          message.error
            ? { status: message.invalid ? 400 : 500, text: message.error }
            : { status: 200, text: message.text },
        );
      }
      if (child === mine) next();
    });
    const ended = () => {
      if (child !== mine) return;
      child = null;
      finish({ status: 500, text: "The reader ended." });
      if (waiting.length > 0) start();
    };
    mine.on("error", ended);
    mine.on("exit", ended);
  }
  function next() {
    clearTimeout(idle);
    job = waiting.shift() ?? null;
    if (!job) {
      idle = setTimeout(() => child?.disconnect(), READER_IDLE_MS);
      return;
    }
    job.timer = setTimeout(
      () => giveUp({ status: 504, text: "The question took too long." }),
      QUERY_MS,
    );
    const files = store
      .files()
      .filter(({ dataset }) => dataset === job.question.dataset);
    child.send({ question: job.question, directory, files });
  }
  function giveUp(result) {
    const old = child;
    child = null;
    finish(result);
    old?.kill("SIGKILL");
    if (waiting.length > 0) start();
  }

  return {
    ask(question, client) {
      if (waiting.length >= MAX_QUESTIONS)
        return { status: 503, text: "Too many questions are waiting." };
      return new Promise((resolve) => {
        const mine = { question, resolve };
        waiting.push(mine);
        client.once("close", () => {
          const gone = { status: 499, text: "" };
          if (job === mine) giveUp(gone);
          else if (waiting.includes(mine)) {
            waiting.splice(waiting.indexOf(mine), 1);
            resolve(gone);
          }
        });
        if (!child) start();
        else if (!job && ready && child.connected) next();
      });
    },
    end: () => child?.kill("SIGKILL"),
  };
}

const body = (request) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    request.on("end", () =>
      size > MAX_BODY
        ? reject(new Error("The request is too large."))
        : resolve(Buffer.concat(chunks).toString("utf8")),
    );
    request.on("error", reject);
  });

async function serve() {
  const { data, database, databaseSocket, directory, level, socket } =
    JSON.parse(process.argv[2]);
  // Where processors are short, visitors and reports go before this.
  os.setPriority(os.constants.priority.PRIORITY_LOW);
  const store = openStore({ directory, level });
  const reader = openReader(store, directory);
  const sample = sampler({ data, database, databaseSocket });
  const boot = randomBytes(4).toString("hex");
  const startedAt = Date.now();
  const before = { received: 0, stored: 0, ordinary: 0, errors: 0 };

  function status() {
    const files = store.files();
    const first = (dataset) =>
      files.find((file) => file.dataset === dataset)?.day ?? null;
    return {
      level: level.name,
      bytes: store.state.bytes,
      limitBytes: level.bytes,
      startedAt,
      lastStoredAt: store.state.lastStoredAt,
      firstDay: Object.fromEntries(DATASETS.map((d) => [d, first(d)])),
      retentionDays: level.days,
      // Since this service started.
      dropped: store.dropped,
      paused: store.state.pausedUntil > Date.now() ? store.state.pause : null,
      damaged: store.damaged(),
    };
  }

  async function addRuntime() {
    const values = await sample();
    const { state, dropped } = store;
    Object.assign(values, {
      boot,
      received: state.received - before.received,
      stored: state.stored - before.stored,
      droppedOrdinary: dropped.ordinary - before.ordinary,
      droppedErrors: dropped.errors - before.errors,
      queuedRows: store.queued(),
      oldestQueuedMs: store.oldestQueuedMs(),
      commitMaxMs: state.commitMaxMs,
      storeBytes: state.bytes,
    });
    Object.assign(before, {
      received: state.received,
      stored: state.stored,
      ...dropped,
    });
    state.commitMaxMs = 0;
    store.push(
      "runtime",
      Date.now(),
      Object.keys(RUNTIME_COLUMNS).map((name) => values[name] ?? null),
      "errors",
      1_000,
    );
  }

  const server = createServer(async (request, response) => {
    const reply = (code, text = "") => {
      response.statusCode = code;
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end(text);
    };
    try {
      const text = await body(request);
      if (request.method === "POST" && request.url === "/points") {
        const [ordinary, errors] = (request.headers["x-dropped"] ?? "")
          .split(",")
          .map(Number);
        store.dropped.ordinary += ordinary || 0;
        store.dropped.errors += errors || 0;
        reply(204);
        takeLines(store, text);
      } else if (request.method === "POST" && request.url === "/questions") {
        const question = JSON.parse(text);
        const result = await reader.ask(question, response);
        reply(result.status, result.text);
      } else if (request.method === "GET" && request.url === "/status") {
        reply(200, JSON.stringify(status()));
      } else reply(404);
    } catch (error) {
      reply(400, String(error.message));
    }
  });
  server.keepAliveTimeout = 60_000;
  rmSync(socket, { force: true });
  server.on("error", (error) => {
    console.error("[observability] cannot listen", error.message);
    process.exit(1);
  });
  server.listen(socket, () =>
    console.log(
      `[observability] keeping up to ${level.bytes / MB} MB in ${directory}`,
    ),
  );

  const turn = () => {
    const more = store.commit();
    // Between two batches, other requests have their turn.
    setTimeout(turn, more ? 5 : COMMIT_MS);
  };
  setTimeout(turn, COMMIT_MS);
  const every = (ms, work) =>
    setInterval(() => {
      Promise.resolve()
        .then(work)
        .catch((error) =>
          console.error("[observability] failed", error.message),
        );
    }, ms);
  store.tidy();
  every(60_000, () => store.tidy());
  every(60_000, addRuntime);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    reader.end();
    // Requests that workerd has sent are read before this.
    setTimeout(() => {
      while (store.commit());
      store.close();
      process.exit(0);
    }, 100);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // The supervisor is gone: nobody would stop or restart this process.
  process.on("disconnect", stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await serve();

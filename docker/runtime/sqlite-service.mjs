// The database of the Docker build: serves the HTTP protocol of workerd's D1
// binding (POST /query and /execute) from an ordinary SQLite file.
//
// A thread writes and processes read. In WAL mode they do not wait for each
// other, so a slow report cannot hold up collection. Short reads have a process
// of their own, so that it cannot hold up a sign-in either. Each of them runs
// one request at a time and each request is one transaction, as in D1.
//
// Readers are processes because nothing else can end a statement of SQLite from
// outside: a thread would go on with a report that was given up.
import { fork } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { findsRowsByKey, processors, SHORT_TABLES } from "./readers.mjs";

const BOOKMARK = "x-cf-d1-session-commit-token";
// D1's own words: the application recognises them and repeats small reads.
const QUEUED_TOO_LONG =
  "D1 DB is overloaded. Requests queued for too long.: SQLITE_BUSY";
const QUEUE_FULL =
  "D1 DB is overloaded. Too many requests queued.: SQLITE_BUSY";
const NOBODY_WAITS = "The request was given up.";
const TIMED_OUT =
  "D1 DB storage operation exceeded timeout which caused object to be reset.";
const READER = "--reader";

if (!isMainThread) await work(workerData, parentPort);
else if (process.argv[2] === READER) await read();
else await serve();

function setting(name, fallback, min, max) {
  const text = process.env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(
      `${name} must be a whole number between ${min} and ${max}.`,
    );
  return value;
}

async function serve() {
  const [file, socket] = process.argv.slice(2);
  const cacheMb = setting("INSIGHTFLARE_DB_CACHE_MB", 64, 1, 65_536);
  const reports = setting(
    "INSIGHTFLARE_DB_READERS",
    processors() < 2 ? 1 : 2,
    1,
    64,
  );
  const timeoutMs =
    setting("INSIGHTFLARE_DB_TIMEOUT_SECONDS", 30, 1, 3_600) * 1_000;
  const queueMs =
    setting("INSIGHTFLARE_DB_QUEUE_SECONDS", 10, 1, 3_600) * 1_000;
  const reportQueueMs =
    setting("INSIGHTFLARE_DB_REPORT_QUEUE_SECONDS", 30, 1, 3_600) * 1_000;
  const maxQueued = 500;

  let calls = 0;

  /** @param {"write" | "short" | "report"} kind */
  function pool(kind, size, waitMs) {
    const write = kind === "write";
    const queue = [];
    const idle = [];
    const threads = new Set();
    const nothing = {
      Requests: 0,
      QueuedMax: 0,
      WaitMaxMs: 0,
      WaitSumMs: 0,
      RunMaxMs: 0,
      RunSumMs: 0,
      TimedOut: 0,
      Refused: 0,
    };
    let counted = { ...nothing };
    const count = (what, since) => {
      const ms = performance.now() - since;
      counted[`${what}MaxMs`] = Math.max(counted[`${what}MaxMs`], ms);
      counted[`${what}SumMs`] += ms;
      return performance.now();
    };

    async function add() {
      const self = fileURLToPath(import.meta.url);
      const worker = write
        ? new Worker(self, { workerData: { file, kind, cacheMb } })
        : fork(self, [READER, file, kind, String(cacheMb)], {
            serialization: "advanced",
            // It ends with this process, also in the middle of a statement.
            execPath: "setpriv",
            execArgv: ["--pdeathsig", "KILL", process.execPath],
          });
      const thread = { worker, job: null };
      threads.add(thread);
      await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () =>
          reject(new Error(`The worker "${kind}" ended while it started.`)),
        );
      });
      worker.on("error", (error) => {
        // Of a reader, this only says early that it has ended.
        if (!write) return;
        // SQLite recovers a half-written file when it is opened again, so a
        // fresh process is the safe answer to a broken thread.
        console.error("[database] a thread failed", error);
        leave(1);
      });
      worker.on("message", (answer) => {
        if (thread.stopped) return;
        finish(thread, answer);
        idle.push(thread);
        next();
      });
      // A reader was stopped below, or needed more memory than there is.
      worker.on("exit", (code, signal) => {
        if (!thread.stopped)
          console.error(`[database] a reader ended (${signal ?? code})`);
        finish(thread, failure("The database reader ended."));
        threads.delete(thread);
        if (idle.includes(thread)) idle.splice(idle.indexOf(thread), 1);
        add().catch((error) => {
          console.error("[database] cannot start a reader", error);
          leave(1);
        });
      });
      idle.push(thread);
      next();
    }

    function finish(thread, answer) {
      const { job } = thread;
      thread.job = null;
      if (!job) return;
      clearTimeout(job.timer);
      count("Run", job.since);
      job.resolve(answer);
    }

    /** The exit brings a new reader. */
    function stop(thread) {
      thread.stopped = true;
      thread.worker.kill("SIGKILL");
    }

    function next() {
      while (idle.length > 0 && queue.length > 0) {
        const job = queue.shift();
        clearTimeout(job.timer);
        const thread = idle.pop();
        thread.job = job;
        job.since = count("Wait", job.since);
        job.timer = setTimeout(() => giveUp(thread), timeoutMs);
        if (write) thread.worker.postMessage(job.request);
        else thread.worker.send(job.request);
      }
    }

    function giveUp(thread) {
      console.error(
        `[database] gave up a statement after ${timeoutMs / 1_000} s`,
      );
      counted.TimedOut += 1;
      if (write) return leave(1);
      finish(thread, failure(TIMED_OUT));
      stop(thread);
    }

    /** @param {import("node:http").ServerResponse} [client] who may hang up */
    function run(request, client) {
      if (client?.destroyed) return failure(NOBODY_WAITS);
      counted.Requests += 1;
      if (queue.length >= maxQueued) {
        counted.Refused += 1;
        return failure(QUEUE_FULL);
      }
      return new Promise((resolve) => {
        const job = { request, resolve, since: performance.now() };
        const unqueue = (answer) => {
          queue.splice(queue.indexOf(job), 1);
          clearTimeout(job.timer);
          resolve(answer);
        };
        job.timer = setTimeout(() => {
          counted.Refused += 1;
          unqueue(failure(QUEUED_TOO_LONG));
        }, waitMs);
        queue.push(job);
        counted.QueuedMax = Math.max(counted.QueuedMax, queue.length);
        client?.once("close", () => {
          if (queue.includes(job)) unqueue(failure(NOBODY_WAITS));
          for (const thread of threads) if (thread.job === job) stop(thread);
        });
        next();
      });
    }

    return {
      run,
      start: () => Promise.all(Array.from({ length: size }, add)),
      busy: () => [...threads].some(({ job }) => job),
      /** Of the time since this was asked before. */
      statistics: () => {
        const before = counted;
        counted = { ...nothing };
        return Object.entries(before).map(([name, value]) => [
          `${kind}${name}`,
          value,
        ]);
      },
      end: () => threads.forEach(stop),
    };
  }

  const writer = pool("write", 1, queueMs);
  const short = pool("short", 1, queueMs);
  const report = pool("report", reports, reportQueueMs);

  /**
   * process.exit() waits for the writer, also in the middle of a statement.
   * Ending at once is safe: an unfinished write is undone when the file is
   * opened again.
   */
  function leave(code) {
    short.end();
    report.end();
    if (writer.busy()) process.kill(process.pid, "SIGKILL");
    else process.exit(code);
  }

  /**
   * Only SQLite can tell which tables a statement reads, and only by compiling
   * it. The process for short reads does that with each text that is new, and
   * hands back what is a report. These are the texts that it handed back.
   */
  const knownReports = new Set();
  async function readOnly(job, client) {
    if (!job.queries.some(({ sql }) => knownReports.has(sql))) {
      const answer = await short.run(job);
      if (!answer.reports) return answer;
      for (const sql of answer.reports) {
        if (knownReports.size >= 500)
          knownReports.delete(knownReports.values().next().value);
        knownReports.add(sql);
      }
    }
    return report.run(job, client);
  }

  // The writer creates the files that a read-only connection expects to find.
  await writer.start();
  await Promise.all([short.start(), report.start()]);

  // For observability.mjs, which asks once a minute; nobody else may, because
  // each answer starts the counting again.
  const loopDelay = monitorEventLoopDelay({ resolution: 50 });
  loopDelay.enable();
  function statistics() {
    const ms = (nanoseconds) =>
      Number.isFinite(nanoseconds) ? Math.max(0, nanoseconds / 1e6 - 50) : null;
    const values = {
      databaseLoopDelayP99Ms: ms(loopDelay.percentile(99)),
      databaseLoopDelayMaxMs: loopDelay.count > 0 ? ms(loopDelay.max) : null,
      ...Object.fromEntries(
        [writer, short, report].flatMap((each) => each.statistics()),
      ),
    };
    loopDelay.reset();
    return { text: JSON.stringify(values) };
  }

  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const url = new URL(request.url, "http://database");
      let answer;
      if (request.method === "GET" && url.pathname === "/health") {
        const probe = { queries: [{ sql: "SELECT 1" }], columns: true };
        // Not the reports: being busy with long ones is no fault.
        const checks = await Promise.all([writer.run(probe), short.run(probe)]);
        answer = checks.find(({ ok }) => !ok) ?? checks[0];
        response.statusCode = answer.ok ? 200 : 503;
      } else if (request.method === "GET" && url.pathname === "/statistics") {
        answer = statistics();
      } else if (
        request.method === "POST" &&
        (url.pathname === "/query" || url.pathname === "/execute")
      ) {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const job = {
            queries: Array.isArray(body) ? body : [body],
            columns:
              url.searchParams.get("resultsFormat") === "ROWS_AND_COLUMNS",
          };
          if (job.queries.every(({ sql }) => onlyReads(sql)))
            answer = await readOnly(job, response);
          if (!answer || answer.readonly) answer = await writer.run(job);
        } catch (error) {
          answer = failure(String(error?.message ?? error));
        }
      } else {
        response.statusCode = 404;
        answer = failure("Not found");
      }
      // All connections read the same file, so a bookmark only has to sort
      // after the ones before it.
      if (request.headers[BOOKMARK]?.trim())
        response.setHeader(
          BOOKMARK,
          `${Date.now().toString(16).padStart(12, "0")}-${(++calls).toString(16).padStart(8, "0")}`,
        );
      response.setHeader("content-type", "application/json");
      response.end(answer.text);
    });
  });
  server.keepAliveTimeout = 60_000;
  rmSync(socket, { force: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  process.send?.("ready");
  console.log(
    `[database] serving with 1 writer, 1 reader for short requests and ${reports} for reports, ${cacheMb} MB of cache each`,
  );

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeIdleConnections();
    await writer.run({ queries: [], close: true });
    leave(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // The supervisor is gone: nobody would stop or restart this process.
  process.on("disconnect", stop);
}

function failure(error) {
  return { ok: false, text: JSON.stringify({ success: false, error }) };
}

// A statement this misses goes to the writer, which is slower but not wrong.
// One it wrongly lets through is refused by the read-only connection and
// repeated on the writer.
function onlyReads(sql) {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/, "");
  if (/^(?:select|values|explain)\b/i.test(text)) return true;
  return (
    /^with\b/i.test(text) &&
    !/\b(?:insert\s+(?:or|into)|replace\s+into|delete\s+from|update\s)/i.test(
      text,
    )
  );
}

/** Whether anything but comments follows a semicolon outside quotes. */
function hasSeveralStatements(sql) {
  const tokens =
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|;|\s+|[^\s;'"`[/-]+|./g;
  let ended = false;
  for (const [token] of sql.matchAll(tokens)) {
    if (token === ";") ended = true;
    else if (ended && !/^(?:\s|--|\/\*)/.test(token)) return true;
  }
  return false;
}

async function read() {
  const [file, kind, cacheMb] = process.argv.slice(3);
  // Where processors are short, everything else goes before a report.
  if (kind === "report")
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  await work(
    { file, kind, cacheMb: Number(cacheMb) },
    {
      on: (event, listener) => process.on(event, listener),
      postMessage: (message) => process.send(message),
    },
  );
}

async function work({ file, kind, cacheMb }, port) {
  const { DatabaseSync, constants } = await import("node:sqlite");
  const codes = Object.fromEntries(
    // Primary result codes, which node:sqlite reports as numbers only.
    "ERROR INTERNAL PERM ABORT BUSY LOCKED NOMEM READONLY INTERRUPT IOERR CORRUPT NOTFOUND FULL CANTOPEN PROTOCOL EMPTY SCHEMA TOOBIG CONSTRAINT MISMATCH MISUSE NOLFS AUTH FORMAT RANGE NOTADB"
      .split(" ")
      .map((name, index) => [index + 1, `SQLITE_${name}`]),
  );
  const write = kind === "write";
  const db = new DatabaseSync(file, { readOnly: !write, timeout: 5_000 });
  db.exec(`PRAGMA cache_size = -${cacheMb * 1_024}`);
  if (write)
    // FULL: a commit is on the disk before it is confirmed.
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 67108864",
    );
  // SQLite asks for each table that a statement reads while it compiles it.
  const tables = new Set();
  db.setAuthorizer((action, name) => {
    if (action === constants.SQLITE_READ) tables.add(name);
    // What D1 refuses too: a statement must not reach other files.
    return action === constants.SQLITE_ATTACH ||
      action === constants.SQLITE_DETACH
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK;
  });

  const statements = new Map();
  const counters = db.prepare(
    "SELECT total_changes() AS changes, last_insert_rowid() AS id",
  );
  counters.setReadBigInts(true);
  const fileSize = db.prepare(
    "SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size",
  );
  const isTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?");

  function prepare(sql) {
    let statement = statements.get(sql);
    if (statement) {
      statements.delete(sql);
    } else {
      statement = db.prepare(sql);
      statement.setReturnArrays(true);
      // D1 rounds an integer beyond 2^53, where node:sqlite refuses it. Only a
      // thread that reads can repeat a statement once that happens.
      statement.setReadBigInts(write);
      if (statements.size >= 500)
        statements.delete(statements.keys().next().value);
    }
    statements.set(sql, statement);
    return statement;
  }

  // JSON turns a blob into a list of its bytes, in both directions.
  const valuesOf = (params) =>
    (params ?? []).map((value) =>
      Array.isArray(value) ? Uint8Array.from(value) : value,
    );

  function isReport({ sql, params }) {
    if (statements.has(sql)) return false;
    if (hasSeveralStatements(sql)) return true;
    try {
      tables.clear();
      prepare(sql);
      const short = [...tables].every(
        // Names of WITH and functions of SQLite, like json_each, are there too.
        (name) => SHORT_TABLES.has(name) || !isTable.get(name),
      );
      if (short || findsRowsByKey(db, sql, valuesOf(params))) return false;
      statements.delete(sql);
      return true;
    } catch {
      // Running it will say what is wrong with it.
      return true;
    }
  }

  function run({ sql, params }, columns) {
    const started = performance.now();
    const before = write ? counters.get() : null;
    // A prepared statement is only the first one of a text.
    const script = !statements.has(sql) && hasSeveralStatements(sql);
    if (script && params?.length)
      throw new Error(
        "A prepared SQL statement must contain only one statement.",
      );
    if (script) db.exec(sql);
    const statement = script ? null : prepare(sql);
    const values = valuesOf(params);
    const names = statement?.columns().map(({ name }) => name) ?? [];
    let rows = [];
    if (names.length === 0) {
      statement?.run(...values);
    } else {
      try {
        rows = statement.all(...values);
      } catch (error) {
        if (write || error.code !== "ERR_OUT_OF_RANGE") throw error;
        statement.setReadBigInts(true);
        rows = statement.all(...values);
      }
      for (const row of rows)
        for (let index = 0; index < row.length; index += 1) {
          const value = row[index];
          if (typeof value === "bigint") row[index] = Number(value);
          else if (value instanceof Uint8Array) row[index] = [...value];
        }
    }
    const after = write ? counters.get() : null;
    const changes = after ? Number(after.changes - before.changes) : 0;
    const duration = performance.now() - started;
    return {
      success: true,
      results: columns
        ? { columns: names, rows }
        : rows.map((row) =>
            Object.fromEntries(names.map((name, index) => [name, row[index]])),
          ),
      // No rows_read: SQLite does not count them, and a guess would mislead
      // the features that decide by it.
      meta: {
        served_by: "sqlite",
        served_by_primary: true,
        total_attempts: 1,
        duration,
        timings: { sql_duration_ms: duration },
        changes,
        last_row_id: Number(after?.id ?? 0),
        changed_db: changes > 0,
        size_after: fileSize.get().bytes,
        rows_written: changes,
      },
    };
  }

  port.on("message", ({ queries, columns, close }) => {
    if (close) {
      db.close();
      port.postMessage({ ok: true, text: "" });
      return;
    }
    if (kind === "short") {
      const reports = queries.filter(isReport).map(({ sql }) => sql);
      if (reports.length > 0) return port.postMessage({ reports });
    }
    let answer;
    try {
      const alone = !write && queries.length === 1;
      if (!alone) db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const results = queries.map((query) => run(query, columns));
        if (!alone) db.exec("COMMIT");
        answer = { ok: true, text: JSON.stringify(results) };
      } catch (error) {
        // SQLite has already rolled back after some errors, like a full disk.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      const code = codes[error.errcode & 255];
      answer = {
        ...failure(code ? `${error.message}: ${code}` : String(error.message)),
        readonly: code === "SQLITE_READONLY",
      };
    }
    port.postMessage(answer);
  });
  port.postMessage("ready");
}

// The database of the Docker build: serves the HTTP protocol of workerd's D1
// binding (POST /query and /execute) from an ordinary SQLite file.
//
// One thread writes; several read. In WAL mode they do not wait for each other,
// so a slow report cannot hold up collection. A thread runs one request at a
// time and each request is one transaction, as in D1.
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

const BOOKMARK = "x-cf-d1-session-commit-token";
// D1's own words: the application recognises them and repeats small reads.
const QUEUED_TOO_LONG =
  "D1 DB is overloaded. Requests queued for too long.: SQLITE_BUSY";
const QUEUE_FULL =
  "D1 DB is overloaded. Too many requests queued.: SQLITE_BUSY";
const TIMED_OUT =
  "D1 DB storage operation exceeded timeout which caused object to be reset.";

if (isMainThread) await serve();
else await runThread();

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
  const readers = setting("INSIGHTFLARE_DB_READERS", 2, 1, 64);
  const timeoutMs =
    setting("INSIGHTFLARE_DB_TIMEOUT_SECONDS", 30, 1, 3_600) * 1_000;
  const queueMs =
    setting("INSIGHTFLARE_DB_QUEUE_SECONDS", 10, 1, 3_600) * 1_000;
  const maxQueued = 500;
  const maxAbandoned = 4;

  let abandoned = 0;
  let calls = 0;

  function pool(write, size) {
    const queue = [];
    const idle = [];
    const threads = new Set();

    async function add() {
      const worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: { file, write, cacheMb },
      });
      const thread = { worker, job: null };
      threads.add(thread);
      await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      worker.on("error", (error) => {
        // SQLite recovers a half-written file when it is opened again, so a
        // fresh process is the safe answer to a broken thread.
        console.error("[database] a thread failed", error);
        leave(1);
      });
      worker.on("message", (answer) => {
        const { job } = thread;
        thread.job = null;
        if (job) {
          clearTimeout(job.timer);
          job.resolve(answer);
        } else {
          // Its request was given up and another thread has taken its place.
          abandoned -= 1;
          threads.delete(thread);
          void worker.terminate();
          return;
        }
        idle.push(thread);
        next();
      });
      idle.push(thread);
      next();
    }

    function next() {
      while (idle.length > 0 && queue.length > 0) {
        const job = queue.shift();
        clearTimeout(job.timer);
        const thread = idle.pop();
        thread.job = job;
        job.timer = setTimeout(() => giveUp(thread), timeoutMs);
        thread.worker.postMessage(job.request);
      }
    }

    // SQLite cannot be interrupted from here. The caller gets an error now, the
    // thread goes once its statement ends, and a new one serves the queue.
    function giveUp(thread) {
      const { job } = thread;
      thread.job = null;
      abandoned += 1;
      console.error(
        `[database] gave up a statement after ${timeoutMs / 1_000} s`,
      );
      job.resolve(failure(TIMED_OUT));
      if (write || abandoned > maxAbandoned) return leave(1);
      void add();
    }

    function run(request) {
      if (queue.length >= maxQueued) return failure(QUEUE_FULL);
      return new Promise((resolve) => {
        const job = { request, resolve };
        job.timer = setTimeout(() => {
          queue.splice(queue.indexOf(job), 1);
          resolve(failure(QUEUED_TOO_LONG));
        }, queueMs);
        queue.push(job);
        next();
      });
    }

    return {
      run,
      start: () => Promise.all(Array.from({ length: size }, add)),
      busy: () => [...threads].some(({ job }) => job),
    };
  }

  const writer = pool(true, 1);
  const reader = pool(false, readers);

  /**
   * process.exit() waits for every thread, also for one that is in the middle
   * of a statement. Ending at once is safe: an unfinished write is undone when
   * the file is opened again.
   */
  function leave(code) {
    if (abandoned > 0 || writer.busy() || reader.busy())
      process.kill(process.pid, "SIGKILL");
    else process.exit(code);
  }

  // The writer creates the files that a read-only connection expects to find.
  await writer.start();
  await reader.start();

  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const url = new URL(request.url, "http://database");
      let answer;
      if (request.method === "GET" && url.pathname === "/health") {
        const probe = { queries: [{ sql: "SELECT 1" }], columns: true };
        const checks = await Promise.all([
          writer.run(probe),
          reader.run(probe),
        ]);
        answer = checks.find(({ ok }) => !ok) ?? checks[0];
        response.statusCode = answer.ok ? 200 : 503;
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
          const readOnly = job.queries.every(({ sql }) => onlyReads(sql));
          answer = await (readOnly ? reader : writer).run(job);
          if (readOnly && answer.readonly) answer = await writer.run(job);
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
    `[database] serving with 1 writer and ${readers} readers, ${cacheMb} MB of cache each`,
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

async function runThread() {
  const { DatabaseSync, constants } = await import("node:sqlite");
  const codes = Object.fromEntries(
    // Primary result codes, which node:sqlite reports as numbers only.
    "ERROR INTERNAL PERM ABORT BUSY LOCKED NOMEM READONLY INTERRUPT IOERR CORRUPT NOTFOUND FULL CANTOPEN PROTOCOL EMPTY SCHEMA TOOBIG CONSTRAINT MISMATCH MISUSE NOLFS AUTH FORMAT RANGE NOTADB"
      .split(" ")
      .map((name, index) => [index + 1, `SQLITE_${name}`]),
  );
  const { file, write, cacheMb } = workerData;
  const db = new DatabaseSync(file, { readOnly: !write, timeout: 5_000 });
  db.exec(`PRAGMA cache_size = -${cacheMb * 1_024}`);
  if (write)
    // FULL: a commit is on the disk before it is confirmed.
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 67108864",
    );
  // What D1 refuses too: a statement must not reach other files.
  db.setAuthorizer((action) =>
    action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  );

  const statements = new Map();
  const counters = db.prepare(
    "SELECT total_changes() AS changes, last_insert_rowid() AS id",
  );
  counters.setReadBigInts(true);
  const fileSize = db.prepare(
    "SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size",
  );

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
    // JSON turns a blob into a list of its bytes, in both directions.
    const values = (params ?? []).map((value) =>
      Array.isArray(value) ? Uint8Array.from(value) : value,
    );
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

  parentPort.on("message", ({ queries, columns, close }) => {
    if (close) {
      db.close();
      parentPort.postMessage({ ok: true, text: "" });
      return;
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
    parentPort.postMessage(answer);
  });
  parentPort.postMessage("ready");
}

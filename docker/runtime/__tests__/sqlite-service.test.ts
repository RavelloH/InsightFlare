import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  canRun,
  open,
  query as readFile,
  removeTemporaryDirectories,
  start,
  temporaryDirectory,
  until,
} from "./support";

interface Query {
  sql: string;
  params?: unknown[];
}
interface Answer {
  status: number;
  bookmark: string | undefined;
  body: any;
}

const running = new Set<ChildProcess>();

async function serve(env: Record<string, string> = {}) {
  const directory = temporaryDirectory();
  const file = path.join(directory, "main.sqlite");
  const socketPath = path.join(directory, "sqlite.sock");
  const db = open(file);
  db.exec(`
    CREATE TABLE teams(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
    CREATE TABLE sites(id INTEGER PRIMARY KEY, team INTEGER REFERENCES teams(id));
    CREATE TABLE visits(visit_id TEXT PRIMARY KEY, path TEXT);
    INSERT INTO visits VALUES ('v1', '/one'), ('v2', '/two');
  `);
  db.close();
  const child = start("sqlite-service.mjs", [file, socketPath], env);
  running.add(child);
  let errors = "";
  child.stderr!.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const ended = new Promise<number | string | null>((resolve) =>
    child.once("exit", (code, signal) => {
      running.delete(child);
      resolve(signal ?? code);
    }),
  );
  const ready = await Promise.race([
    new Promise((resolve) => child.once("message", resolve)),
    ended,
  ]);

  const request = (
    method: string,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Promise<Answer>((resolve, reject) => {
      const sent = http.request(
        { socketPath, method, path: url, headers },
        (response) => {
          let text = "";
          response.on("data", (chunk: Buffer) => (text += chunk.toString()));
          response.on("end", () =>
            resolve({
              status: response.statusCode!,
              bookmark: response.headers["x-cf-d1-session-commit-token"] as
                string | undefined,
              body: text ? JSON.parse(text) : null,
            }),
          );
        },
      );
      sent.on("error", reject);
      sent.end(
        typeof body === "string" || body === undefined
          ? body
          : JSON.stringify(body),
      );
    });
  /** As the D1 binding sends it: the answers as columns and rows. */
  const send = async (queries: Query | Query[]) =>
    (await request("POST", "/query?resultsFormat=ROWS_AND_COLUMNS", queries))
      .body;
  const rows = async (sql: string, params?: unknown[]) => {
    const answer = await send({ sql, params });
    if (!Array.isArray(answer)) throw new Error(answer.error);
    return answer[0].results.rows as unknown[][];
  };
  return {
    child,
    ended,
    file,
    socketPath,
    ready,
    request,
    send,
    rows,
    errors: () => errors,
  };
}

const slowRead = (rows: number) =>
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) SELECT count(*) FROM n`;
/** Counts as a report, because it reads the visits. */
const slowReport = (rows: number) =>
  `${slowRead(rows)} WHERE (SELECT count(*) FROM visits) = 2`;
/** Long enough for a request that was sent before to be at work. */
const moment = () => new Promise((resolve) => setTimeout(resolve, 200));
/** Its process for short reads and those for reports. */
const readersOf = ({ pid }: ChildProcess) =>
  readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
    .trim()
    .split(" ")
    .map(Number);
/** Nothing when there is no such process. */
const statusOf = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return "";
  }
};
const ENDLESS = 20_000_000_000;

describe.runIf(canRun)("database service", { timeout: 30_000 }, () => {
  let service: Awaited<ReturnType<typeof serve>>;

  beforeAll(async () => {
    service = await serve();
  });
  afterAll(() => {
    for (const child of running) child.kill("SIGKILL");
    removeTemporaryDirectories();
  });

  describe("values, as D1 gives them", () => {
    it("binds whole numbers like D1, which divides them as decimals", async () => {
      expect(await service.rows("SELECT ?1 / 2, typeof(?1)", [5])).toEqual([
        [2.5, "real"],
      ]);
    });

    it("stores a bound number as a whole one in a column for these", async () => {
      await service.send({
        sql: "INSERT INTO teams(id, name) VALUES (?, ?)",
        params: [-7, "negative"],
      });
      expect(
        await service.rows(
          "SELECT id, typeof(id) FROM teams WHERE id = ?",
          [-7],
        ),
      ).toEqual([[-7, "integer"]]);
    });

    it("rounds integers beyond 2^53 when reading and when writing", async () => {
      const big = 9_007_199_254_740_993n;
      const rounded = Number(big);
      // Twice: the second time the statement is already prepared.
      for (let time = 0; time < 2; time += 1)
        expect(await service.rows(`SELECT ${big}, 7`)).toEqual([[rounded, 7]]);
      const answer = await service.send({
        sql: `INSERT INTO teams(id, name) VALUES (${big}, 'big') RETURNING id, name`,
      });
      expect(answer[0].results.rows).toEqual([[rounded, "big"]]);
      expect(answer[0].meta.last_row_id).toBe(rounded);
      expect(answer[0].meta.changes).toBe(1);
    });

    it("carries blobs as lists of bytes in both directions", async () => {
      expect(
        await service.rows("SELECT ?1, typeof(?1), length(?1)", [[0, 255, 7]]),
      ).toEqual([[[0, 255, 7], "blob", 3]]);
    });

    it("keeps null, text and columns with the same name", async () => {
      const [answer] = await service.send({
        sql: "SELECT ? AS a, ? AS a",
        params: [null, "𝄞 ' \" \\"],
      });
      expect(answer.results).toEqual({
        columns: ["a", "a"],
        rows: [[null, "𝄞 ' \" \\"]],
      });
    });

    it("gives objects unless columns are asked for", async () => {
      const { body } = await service.request("POST", "/query", {
        sql: "SELECT 1 AS one",
      });
      expect(body[0].results).toEqual([{ one: 1 }]);
    });
  });

  describe("writes", () => {
    it("reports what a write has changed, and no rows read", async () => {
      await service.send({ sql: "INSERT INTO teams VALUES (100, 'a')" });
      const [answer] = await service.send({
        sql: "UPDATE teams SET name = 'b' WHERE id = 100",
      });
      expect(answer).toMatchObject({
        success: true,
        meta: { changes: 1, rows_written: 1, changed_db: true },
      });
      expect(answer.meta).not.toHaveProperty("rows_read");
      const [read] = await service.send({ sql: "SELECT 1" });
      expect(read.meta).toMatchObject({ changes: 0, changed_db: false });
    });

    it("takes back a whole batch when one statement fails", async () => {
      const answer = await service.send([
        { sql: "INSERT INTO teams VALUES (200, 'first')" },
        { sql: "INSERT INTO teams VALUES (201, 'first')" },
        { sql: "INSERT INTO teams VALUES (202, 'third')" },
      ]);
      expect(answer).toEqual({
        success: false,
        error: "UNIQUE constraint failed: teams.name: SQLITE_CONSTRAINT",
      });
      expect(
        await service.rows("SELECT * FROM teams WHERE id BETWEEN 200 AND 202"),
      ).toEqual([]);
    });

    it("shows a batch its own writes, in order", async () => {
      const answer = await service.send([
        { sql: "INSERT INTO teams VALUES (?, ?)", params: [300, "seen"] },
        { sql: "SELECT name FROM teams WHERE id = 300" },
      ]);
      expect(answer[1].results.rows).toEqual([["seen"]]);
    });

    it("checks foreign keys", async () => {
      expect(
        await service.send({ sql: "INSERT INTO sites VALUES (1, 999)" }),
      ).toEqual({
        success: false,
        error: "FOREIGN KEY constraint failed: SQLITE_CONSTRAINT",
      });
    });

    it("sends a write that looks like a read to the writer", async () => {
      // A name that hides the word the service looks for.
      const answer = await service.send({
        sql: "WITH source(id, name) AS (VALUES (400, 'hidden')) INSERT/**/INTO teams SELECT id, name FROM source",
      });
      expect(answer[0].meta.changes).toBe(1);
      expect(
        await service.rows("SELECT name FROM teams WHERE id = 400"),
      ).toEqual([["hidden"]]);
    });

    it("runs a text of several statements, like D1's exec", async () => {
      await service.send({
        sql: "INSERT INTO teams VALUES (500, 'a;b'); -- one; more\nINSERT INTO teams VALUES (501, 'c');",
      });
      expect(
        await service.rows(
          "SELECT name FROM teams WHERE id >= 500 AND id < 510",
        ),
      ).toEqual([["a;b"], ["c"]]);
    });

    it("refuses several statements with parameters instead of dropping some", async () => {
      const answer = await service.send({
        sql: "INSERT INTO teams VALUES (?, 'x'); DELETE FROM teams",
        params: [600],
      });
      expect(answer.error).toBe(
        "A prepared SQL statement must contain only one statement.",
      );
      expect(await service.rows("SELECT 1 FROM teams WHERE id = 600")).toEqual(
        [],
      );
    });

    it("has a confirmed write on the disk, readable by others", async () => {
      await service.send({ sql: "INSERT INTO teams VALUES (700, 'stored')" });
      expect(
        readFile(service.file, "SELECT name FROM teams WHERE id = 700"),
      ).toEqual([{ name: "stored" }]);
      expect(await service.rows("PRAGMA synchronous")).toEqual([[2]]);
    });
  });

  describe("errors", () => {
    it.each([
      ["SELECT * FROM nowhere", "no such table: nowhere: SQLITE_ERROR"],
      ["SELEC 1", 'near "SELEC": syntax error: SQLITE_ERROR'],
      [
        "INSERT INTO teams(name) VALUES (NULL)",
        "NOT NULL constraint failed: teams.name: SQLITE_CONSTRAINT",
      ],
    ])("ends with the name of the code: %s", async (sql, error) => {
      expect(await service.send({ sql })).toEqual({ success: false, error });
    });

    it.each([
      "ATTACH DATABASE '/tmp/other.sqlite' AS other",
      "SELECT 1; VACUUM INTO '/tmp/insightflare-copy.sqlite'",
    ])("does not reach other files: %s", async (sql) => {
      expect((await service.send({ sql })).success).toBe(false);
    });

    it("answers a request that it cannot read", async () => {
      expect((await service.request("POST", "/query", "{")).body.success).toBe(
        false,
      );
      expect((await service.request("POST", "/query", {})).body.success).toBe(
        false,
      );
      expect((await service.request("GET", "/other")).status).toBe(404);
      expect(await service.rows("SELECT 1")).toEqual([[1]]);
    });
  });

  it("gives bookmarks that sort in the order of the calls", async () => {
    const ask = async () =>
      (
        await service.request(
          "POST",
          "/query",
          { sql: "SELECT 1" },
          { "x-cf-d1-session-commit-token": "first-primary" },
        )
      ).bookmark!;
    const first = await ask();
    const second = await ask();
    expect(first < second).toBe(true);
    expect(
      (await service.request("POST", "/query", { sql: "SELECT 1" })).bookmark,
    ).toBeUndefined();
  });

  it("reads a batch of short reads and reports in one go", async () => {
    const answer = await service.send([
      { sql: "SELECT 1" },
      { sql: "SELECT path FROM visits WHERE path > ?", params: ["/p"] },
    ]);
    expect(answer.map((part: any) => part.results.rows)).toEqual([
      [[1]],
      [["/two"]],
    ]);
  });

  it("says that it is healthy when it writes and reads", async () => {
    expect((await service.request("GET", "/health")).status).toBe(200);
  });
});

describe.runIf(canRun)(
  "database service under load",
  { timeout: 30_000 },
  () => {
    afterEach(() => {
      for (const child of running) child.kill("SIGKILL");
    });
    afterAll(removeTemporaryDirectories);

    it("lets everything but reports pass while every reader for these is busy", async () => {
      const { request, rows, send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
      });
      const report = send({ sql: slowReport(ENDLESS) }).catch(() => null);
      let waits = true;
      const next = rows("SELECT count(*) FROM visits").finally(
        () => (waits = false),
      );
      next.catch(() => {});
      await moment();
      const write = await send({ sql: "INSERT INTO teams VALUES (1, 'a')" });
      expect(write[0].meta.changes).toBe(1);
      // Accounts and settings, twice: the second time the text is known.
      for (let time = 0; time < 2; time += 1)
        expect(await rows("SELECT name FROM teams")).toEqual([["a"]]);
      // What collection asks before it writes.
      expect(
        await rows("SELECT path FROM visits WHERE visit_id IN (?, ?)", [
          "v2",
          "v3",
        ]),
      ).toEqual([["/two"]]);
      expect((await request("GET", "/health")).status).toBe(200);
      expect(waits).toBe(true);
      void report;
    });

    it("reads as many reports at once as it is told to", async () => {
      const { rows, send } = await serve({ INSIGHTFLARE_DB_READERS: "2" });
      void send({ sql: slowReport(ENDLESS) }).catch(() => null);
      await moment();
      expect(await rows("SELECT count(*) FROM visits")).toEqual([[2]]);
    });

    it.each([
      ["report", slowReport(ENDLESS), "SELECT count(*) FROM visits", 2],
      ["short read", slowRead(ENDLESS), "SELECT 1", 1],
    ])(
      "gives up a long %s in D1's words and serves the next one",
      async (_kind, endless, sql, expected) => {
        const { errors, rows, send } = await serve({
          INSIGHTFLARE_DB_READERS: "1",
          INSIGHTFLARE_DB_TIMEOUT_SECONDS: "1",
        });
        expect(await send({ sql: endless })).toEqual({
          success: false,
          error:
            "D1 DB storage operation exceeded timeout which caused object to be reset.",
        });
        expect(await rows(sql)).toEqual([[expected]]);
        expect(errors()).toContain("gave up a statement after 1 s");
      },
    );

    it("ends the reports of a caller who has hung up", async () => {
      const { rows, socketPath } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
      });
      const calls = [1, 2].map((time) => {
        const call = http.request({
          socketPath,
          method: "POST",
          path: "/query",
        });
        call.on("error", () => {});
        call.end(JSON.stringify({ sql: slowReport(ENDLESS + time) }));
        return call;
      });
      await moment();
      for (const call of calls) call.destroy();
      expect(await rows("SELECT count(*) FROM visits")).toEqual([[2]]);
    });

    it("replaces a reader that was killed, and tells its caller", async () => {
      const { child, errors, rows, send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
      });
      const report = send({ sql: slowReport(ENDLESS) });
      await moment();
      for (const pid of readersOf(child)) process.kill(pid, "SIGKILL");
      expect(await report).toEqual({
        success: false,
        error: "The database reader ended.",
      });
      // The other one was killed too, but its end may be known later: until
      // then, a request could still go to it.
      await until(
        () => errors().split("a reader ended (SIGKILL)").length > 2,
        "both readers ended",
      );
      expect(await rows("SELECT name FROM teams")).toEqual([]);
      expect(await rows("SELECT count(*) FROM visits")).toEqual([[2]]);
    });

    it("leaves no reader behind when it is killed", async () => {
      const { child, ended, send } = await serve();
      void send({ sql: slowReport(ENDLESS) }).catch(() => null);
      await moment();
      const readers = readersOf(child);
      expect(readers.length).toBeGreaterThan(1);
      child.kill("SIGKILL");
      await ended;
      await until(
        () => readers.every((pid) => !/^State:\s[^Z]/m.test(statusOf(pid))),
        "the readers end",
      );
    });

    it("starts anew when a write takes too long, and keeps none of it", async () => {
      const { ended, file, send } = await serve({
        INSIGHTFLARE_DB_TIMEOUT_SECONDS: "1",
      });
      const write = send([
        { sql: "INSERT INTO teams VALUES (1, 'half')" },
        { sql: `INSERT INTO teams(name) ${slowRead(ENDLESS)}` },
      ]).catch(() => "no answer");
      // Not process.exit(), which would wait for the statement to end.
      expect(await ended).toBe("SIGKILL");
      expect(await write).toBe("no answer");
      const db = open(file);
      expect(db.prepare("SELECT count(*) AS n FROM teams").get()).toEqual({
        n: 0,
      });
      db.close();
    });

    it.each([
      ["a report", slowReport, "SELECT path FROM visits", "REPORT_QUEUE"],
      ["a short read", slowRead, "SELECT 1", "QUEUE"],
    ])(
      "refuses %s that waits too long, in D1's words",
      async (_kind, slow, sql, setting) => {
        const { rows, send } = await serve({
          INSIGHTFLARE_DB_READERS: "1",
          INSIGHTFLARE_DB_TIMEOUT_SECONDS: "3",
          [`INSIGHTFLARE_DB_${setting}_SECONDS`]: "1",
        });
        const before = send({ sql: slow(ENDLESS) });
        await moment();
        expect(await send({ sql })).toEqual({
          success: false,
          error:
            "D1 DB is overloaded. Requests queued for too long.: SQLITE_BUSY",
        });
        await before;
        expect((await rows(sql)).length).toBeGreaterThan(0);
      },
    );

    it("refuses more when 500 reports wait", async () => {
      const { rows, send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
        INSIGHTFLARE_DB_TIMEOUT_SECONDS: "2",
      });
      const report = send({ sql: slowReport(ENDLESS) });
      await moment();
      const answers = Promise.all(
        Array.from({ length: 520 }, () =>
          send({ sql: "SELECT count(*) FROM visits" }),
        ),
      );
      expect(await rows("SELECT 1")).toEqual([[1]]);
      await report;
      const refused = (await answers).filter(
        (answer) => !Array.isArray(answer),
      );
      expect(refused).toHaveLength(20);
      expect(refused[0].error).toBe(
        "D1 DB is overloaded. Too many requests queued.: SQLITE_BUSY",
      );
    });

    it("closes the database when it is told to stop", async () => {
      const { child, ended, file, send } = await serve();
      await send({ sql: "INSERT INTO teams VALUES (1, 'kept')" });
      child.kill("SIGTERM");
      expect(await ended).toBe(0);
      expect(readFile(file, "SELECT name FROM teams")).toEqual([
        { name: "kept" },
      ]);
    });

    it("does not wait for a report when it is told to stop", async () => {
      const { child, ended, file, send } = await serve();
      await send({ sql: "INSERT INTO teams VALUES (1, 'kept')" });
      const report = send({ sql: slowReport(ENDLESS) }).catch(
        () => "no answer",
      );
      await moment();
      const asked = performance.now();
      child.kill("SIGTERM");
      await ended;
      expect(performance.now() - asked).toBeLessThan(2_000);
      expect(await report).toBe("no answer");
      expect(readFile(file, "SELECT name FROM teams")).toEqual([
        { name: "kept" },
      ]);
    });

    it("says which setting is wrong", async () => {
      const { ended, errors } = await serve({ INSIGHTFLARE_DB_READERS: "two" });
      expect(await ended).toBe(1);
      expect(errors()).toContain(
        "INSIGHTFLARE_DB_READERS must be a whole number between 1 and 64.",
      );
    });
  },
);

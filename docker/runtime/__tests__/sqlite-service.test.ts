import type { ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  canRun,
  open,
  query as readFile,
  removeTemporaryDirectories,
  start,
  temporaryDirectory,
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
    ready,
    request,
    send,
    rows,
    errors: () => errors,
  };
}

const slowRead = (rows: number) =>
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) SELECT count(*) FROM n`;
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

  it("says that it is healthy when both kinds of threads answer", async () => {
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

    it("lets writes pass while every reader is busy", async () => {
      const { send, rows } = await serve({ INSIGHTFLARE_DB_READERS: "1" });
      let busy = true;
      const report = rows(slowRead(8_000_000)).finally(() => (busy = false));
      const write = await send({ sql: "INSERT INTO teams VALUES (1, 'a')" });
      expect(write[0].meta.changes).toBe(1);
      expect(busy).toBe(true);
      expect(await report).toEqual([[8_000_000]]);
    });

    it("gives up a long report in D1's words and serves the next one", async () => {
      const { errors, rows, send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
        INSIGHTFLARE_DB_TIMEOUT_SECONDS: "1",
      });
      expect(await send({ sql: slowRead(ENDLESS) })).toEqual({
        success: false,
        error:
          "D1 DB storage operation exceeded timeout which caused object to be reset.",
      });
      expect(await rows("SELECT 1")).toEqual([[1]]);
      expect(errors()).toContain("gave up a statement after 1 s");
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

    it("refuses what waits too long, in D1's words", async () => {
      const { rows, send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
        INSIGHTFLARE_DB_TIMEOUT_SECONDS: "3",
        INSIGHTFLARE_DB_QUEUE_SECONDS: "1",
      });
      const report = send({ sql: slowRead(ENDLESS) });
      expect(await send({ sql: "SELECT 1" })).toEqual({
        success: false,
        error:
          "D1 DB is overloaded. Requests queued for too long.: SQLITE_BUSY",
      });
      await report;
      expect(await rows("SELECT 1")).toEqual([[1]]);
    });

    it("refuses more when 500 requests wait", async () => {
      const { send } = await serve({
        INSIGHTFLARE_DB_READERS: "1",
        INSIGHTFLARE_DB_TIMEOUT_SECONDS: "2",
      });
      const report = send({ sql: slowRead(ENDLESS) });
      const answers = await Promise.all(
        Array.from({ length: 520 }, () => send({ sql: "SELECT 1" })),
      );
      await report;
      const refused = answers.filter((answer) => !Array.isArray(answer));
      // The report may itself still be one of those that wait.
      expect(refused.length).toBeGreaterThanOrEqual(19);
      expect(refused.length).toBeLessThanOrEqual(21);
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
      const report = send({ sql: slowRead(ENDLESS) }).catch(() => "no answer");
      await new Promise((resolve) => setTimeout(resolve, 100));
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

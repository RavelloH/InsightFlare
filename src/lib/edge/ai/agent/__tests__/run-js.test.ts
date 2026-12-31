import { describe, expect, it } from "vitest";

import { runJs } from "@/lib/edge/ai/agent/run-js";
import type { CliTable } from "@/lib/edge/ai/agent/table";

const NOW = Date.parse("2026-12-27T14:00:00Z");
const table: CliTable = {
  columns: [{ name: "page", key: true }, { name: "views" }],
  rows: [
    ["/", 30],
    ["/tee", 12],
  ],
};
const run = (
  code: string,
  results: ReadonlyMap<string, CliTable> = new Map([["r1", table]]),
) =>
  runJs(
    code,
    { get: (id) => results.get(id), ids: () => [...results.keys()] },
    NOW,
  );

describe("runJs", () => {
  it.each([
    ["r1.rows.reduce((n, x) => n + x.views, 0)", "42"],
    ["const [a] = r1.rows; return a.page", "/"],
    ["console.log('a', 1, { b: 2 }); print('c')", 'a 1 {"b":2}\nc'],
    ["change(30, 12)", "150"],
    ["day('2026-12-27') + day('2026-12-28 10:00')", "1"],
    ["new Date(Date.now()).toISOString()", "2026-12-27T14:00:00.000Z"],
    ["({ a: [1] })", '{"a":[1]}'],
    ["let x = 1;", "(nothing was printed"],
  ])("runs %s", async (code, text) => {
    const result = await run(code);
    expect(result.failed).toBe(false);
    expect(result.text).toContain(text);
  });

  it.each([
    ["while (true) {}", "ran too long"],
    ["const a = []; while (true) a.push('x'.repeat(1e5) + a.length)", "memory"],
    ["const a = []; while (true) a.push({ n: a.length })", "memory"],
    ["(function f() { f(); })()", "Error"],
    ["r2.rows", "Results: r1. rN.rows is a list of objects, e.g."],
    ["fetch('https://example.com')", "fetch"],
    ["process.env", "process"],
    ["throw 'no'", "Error: no"],
  ])("stops %s", async (code, text) => {
    const result = await run(code);
    expect(result.failed).toBe(true);
    expect(result.text).toContain(text);
    // One failure leaves nothing behind for the next.
    expect((await run("1 + 1")).text).toBe("2");
  });

  it("waits for asynchronous code", async () => {
    expect(await run("Promise.resolve(42)")).toEqual({
      failed: false,
      text: "42",
    });
    expect(
      await run("const x = await Promise.resolve(3); console.log(x); return 4"),
    ).toEqual({ failed: false, text: "3\n4" });
    expect((await run("Promise.reject(new Error('no'))")).text).toContain(
      "Error: Error: no",
    );
    expect((await run("new Promise(() => {})")).text).toContain("never comes");
    expect(
      (await run("Promise.resolve().then(() => { for (;;); })")).text,
    ).toContain("ran too long");
  });

  it("starts empty every time", async () => {
    await run("globalThis.kept = 1");
    expect((await run("typeof kept")).text).toBe("undefined");
  });

  it("takes names of columns as data", async () => {
    const odd = new Map<string, CliTable>([
      [
        "r1",
        {
          columns: [{ name: "__proto__" }, { name: "a' b" }],
          rows: [[1, 2]],
        },
      ],
    ]);
    expect((await run("Object.values(r1.rows[0])", odd)).text).toBe("[1,2]");
  });

  it("cuts long output, and explains without results", async () => {
    expect((await run("'x'.repeat(9000)")).text).toContain("print less");
    expect((await run("r1", new Map())).text).toContain("Results: none.");
  });
});

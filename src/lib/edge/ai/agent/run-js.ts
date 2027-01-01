import variant from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";

import { type CliTable, type CliValue, isPercent, usedResults } from "./table";

import wasmModule from "#quickjs.wasm";

/**
 * Of the interpreter as a whole. Its own limit counts almost nothing in this
 * build, and a short loop would fill the memory of the Worker.
 */
const MAX_MEMORY = 32 * 1024 * 1024;
const WASM_PAGE = 65_536;
const MAX_STACK = 256 * 1024;
const MAX_OUTPUT_CHARS = 6_000;
/**
 * QuickJS asks after every 10,000 steps whether to go on. The clock of a
 * Worker stands still while code runs, so only a count can end a loop.
 */
const MAX_INTERRUPTS = 2_000;

const PRELUDE = `
const __out = [];
const __text = (v) => typeof v === "string" ? v : v === undefined ? "undefined" : JSON.stringify(v);
globalThis.console = { log: (...v) => { __out.push(v.map(__text).join(" ")); } };
globalThis.print = console.log;
globalThis.change = (now, before) => before ? Math.round((now / before - 1) * 1000) / 10 : null;
globalThis.day = (time) => new Date(Date.parse(String(time).slice(0, 10) + "T00:00:00Z")).getUTCDay();
`;

const limited = (text: string) =>
  text.length > MAX_OUTPUT_CHARS
    ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n(cut off; print less)`
    : text;

let loaded: Promise<QuickJSWASMModule> | undefined;
/** Set when the running code asked for more memory than there is. */
let full = false;
function quickJs() {
  loaded ??= newQuickJSWASMModuleFromVariant(
    newVariant(variant, { wasmModule }),
  ).then(
    (quick) => {
      const memory = quick.getWasmMemory();
      const grow = memory.grow.bind(memory);
      memory.grow = (pages) => {
        if (memory.buffer.byteLength + pages * WASM_PAGE > MAX_MEMORY) {
          full = true;
          throw new RangeError("The interpreter has no memory left.");
        }
        return grow(pages);
      };
      return quick;
    },
    (error: unknown) => {
      loaded = undefined;
      throw error;
    },
  );
  return loaded;
}

/** The rows of a result as the code sees them. */
export function rowsOf({ columns, rows }: CliTable) {
  return rows.map((row) =>
    Object.fromEntries(columns.map(({ name }, i) => [name, row[i] ?? null])),
  );
}

const MAX_KEPT_ROWS = 1_000;
const MAX_KEPT_COLUMNS = 12;
/** A list of plain objects as a table, or nothing when it is something else. */
function tableOf(
  value: unknown,
  sources: readonly CliTable[],
): CliTable | undefined {
  // What does not come from a result is not data.
  if (
    sources.length === 0 ||
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_KEPT_ROWS
  )
    return undefined;
  const rows = value as unknown[];
  const isCell = (x: unknown) =>
    x === null ||
    x === undefined ||
    ["string", "number", "boolean"].includes(typeof x);
  if (
    !rows.every(
      (row): row is Record<string, CliValue | boolean> =>
        typeof row === "object" &&
        row !== null &&
        !Array.isArray(row) &&
        Object.values(row).every(isCell),
    )
  )
    return undefined;
  const names = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  if (names.length === 0 || names.length > MAX_KEPT_COLUMNS) return undefined;
  const known = sources.flatMap(({ columns }) => columns);
  const cellOf = (x: CliValue | boolean | undefined): CliValue =>
    typeof x === "boolean"
      ? String(x)
      : typeof x === "number" && !Number.isFinite(x)
        ? null
        : (x ?? null);
  return {
    columns: names.map((name) => {
      const same = known.filter((column) => column.name === name);
      const cells = rows.map((row) => cellOf(row[name]));
      const isText = cells.some((x) => typeof x === "string" && !isPercent(x));
      const unit = cells.some(isPercent)
        ? undefined
        : same.find((column) => column.unit)?.unit;
      return {
        name,
        ...(unit && { unit }),
        key: isText || same.some(({ key }) => key),
        // A count of its own adds up, unless it is of visitors or an average.
        add:
          !isText &&
          !cells.some(isPercent) &&
          same.every(({ add }) => add) &&
          !/visitor|user|rate|ratio|avg|average|mean|median|per_|p\d\d|_s$/i.test(
            name,
          ),
      };
    }),
    rows: rows.map((row) => names.map((name) => cellOf(row[name]))),
  };
}

/**
 * Runs code of the model over results that were already read. The interpreter
 * has no network, no bindings and nothing of the host, only this data.
 */
export async function runJs(
  code: string,
  results: { get(id: string): CliTable | undefined; ids(): string[] },
  now: number,
): Promise<{
  text: string;
  failed: boolean;
  /** What it ended with, when that is a table. Then `text` is without it. */
  table?: CliTable;
}> {
  const quick = await quickJs();
  const runtime = quick.newRuntime();
  runtime.setMaxStackSize(MAX_STACK);
  full = false;
  let interrupts = 0;
  runtime.setInterruptHandler(() => ++interrupts > MAX_INTERRUPTS);
  const vm = runtime.newContext();
  try {
    const take = (handle: QuickJSHandle): unknown => {
      const value: unknown = vm.dump(handle);
      if (handle.alive) handle.dispose();
      return value;
    };
    const failure = (handle: QuickJSHandle) => {
      const error = take(handle);
      if (typeof error === "object" && error && "message" in error)
        return {
          error: `${"name" in error ? String(error.name) : "Error"}: ${String(error.message)}`,
        };
      // Without memory there is no error to describe either.
      return { error: full ? "out of memory" : String(error) || "Error" };
    };
    const read = (source: string): { value?: unknown; error?: string } => {
      const result = vm.evalCode(source);
      if (result.error) return failure(result.error);
      // Code with async functions ends with a promise.
      const jobs = runtime.executePendingJobs();
      const state = vm.getPromiseState(result.value);
      const settled =
        state.type === "pending"
          ? null
          : state.type === "rejected"
            ? failure(state.error)
            : { value: take(state.value) };
      if (result.value.alive) result.value.dispose();
      if (jobs.error) return failure(jobs.error);
      return settled ?? { error: "the code waits for what never comes." };
    };
    const sources: CliTable[] = [];
    const data = usedResults(code).flatMap((id) => {
      const table = results.get(id);
      if (table) sources.push(table);
      return table
        ? // Parsed, not pasted: a column can be called "__proto__".
          `globalThis.${id} = JSON.parse(${JSON.stringify(JSON.stringify({ rows: rowsOf(table) }))});`
        : [];
    });
    const setup = read(
      [PRELUDE, ...data, `Date.now = () => ${now};undefined`].join("\n"),
    );
    if (setup.error) throw new Error(`run_js could not start: ${setup.error}`);

    let result = read(code);
    // Both are common, and only valid inside a function.
    if (
      result.error?.startsWith("SyntaxError") &&
      /\b(?:return|await)\b/.test(code)
    )
      result = read(`(async () => {${code}\n})()`);
    if (result.error) {
      const ids = results.ids();
      const last = results.get(ids.at(-1) ?? "");
      const example = last && rowsOf({ ...last, rows: last.rows.slice(0, 1) });
      return {
        failed: true,
        text: [
          `Error: ${/interrupted/.test(result.error) ? "the code ran too long." : result.error}`,
          `Results: ${ids.join(", ") || "none"}. rN.rows is a list of objects${example?.[0] ? `, e.g. ${JSON.stringify(example[0])}` : ""}.`,
        ]
          .map(limited)
          .join("\n"),
      };
    }
    const { value } = result;
    const logs = read(`__out.join("\\n")`).value;
    const table = tableOf(value, sources);
    if (table) return { failed: false, text: limited(String(logs)), table };
    const text =
      [
        logs,
        value === undefined || typeof value === "string"
          ? value
          : JSON.stringify(value),
      ]
        .filter(Boolean)
        .join("\n") ||
      "(nothing was printed; use console.log or end with a value)";
    return { failed: false, text: limited(text) };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

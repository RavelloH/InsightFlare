import { describe, expect, it, vi } from "vitest";

import { runJs } from "@/lib/edge/ai/agent/run-js";
import type { Failures } from "@/lib/edge/ai/agent/store";
import { type CliResult, printResult } from "@/lib/edge/ai/agent/table";
import { runTool } from "@/lib/edge/ai/agent/tools";
import type { Env } from "@/lib/edge/types";

import { memoryResults } from "./world";

vi.mock("@/lib/edge/ai/agent/run-js", () => ({ runJs: vi.fn() }));

const result: CliResult = {
  title: "traffic --by page",
  head: "Shop | 2026-12-21..2026-12-27 (7 days) | no filter",
  siteIds: [],
  columns: [{ name: "page", key: true }, { name: "sessions" }],
  rows: [],
  more: false,
  notes: [],
};

describe("runTool", () => {
  const run = (
    signal = new AbortController().signal,
    failures: Failures = { calls: new Set(), lines: new Set(), inRow: 0 },
    before?: string,
  ) =>
    runTool(
      {
        id: "1",
        type: "function",
        function: { name: "run_js", arguments: '{"code":"1","why":""}' },
      },
      {
        env: {} as Env,
        userId: "user",
        sites: [],
        details: false,
        page: {
          siteId: null,
          from: 0,
          to: 1,
          filter: null,
          timeZone: "UTC",
          place: null,
        },
        now: 1,
        signal,
        results: memoryResults(),
        failures,
        saveCard: vi.fn(),
        card: vi.fn(),
        saveProposal: vi.fn(),
      },
      { from: 0, count: 1, before },
    );

  it("tells the model when a tool breaks, but not after a stop", async () => {
    vi.mocked(runJs).mockRejectedValue(new Error("secret detail"));
    const failed = await run();
    expect(failed).toMatchObject({ failed: true });
    expect(failed.text).toContain("could not be read now");
    expect(failed.text).not.toContain("secret");
    await expect(run(AbortSignal.abort())).rejects.toThrow("secret detail");
  });

  it("sees what an earlier part of the call returned", async () => {
    vi.mocked(runJs).mockReset();
    vi.mocked(runJs).mockResolvedValue({ text: "Error: x", failed: true });
    const failures = {
      calls: new Set<string>(),
      lines: new Set<string>(),
      inRow: 3,
    };
    const { text } = await run(undefined, failures, "[r1] traffic");
    expect(text).toBe("Error: x");
  });

  it("comes to an end when nothing works", async () => {
    vi.mocked(runJs).mockReset();
    vi.mocked(runJs).mockResolvedValue({ text: "Error: x", failed: true });
    const after = async (inRow: number, calls: string[] = []) =>
      (
        await run(undefined, {
          calls: new Set(calls),
          lines: new Set(),
          inRow,
        })
      ).text;
    expect(await after(2)).toBe("Error: x");
    expect(await after(3)).toContain("4 calls in a row failed");
    expect(runJs).toHaveBeenCalledTimes(2);
    expect(await after(8)).toContain("was not run");
    expect(await after(0, ['run_js {"code":"1","why":""}'])).toContain(
      "exactly the same failed before",
    );
    expect(await after(3, ['run_js {"code":"1","why":""}'])).toContain(
      "4 calls in a row failed",
    );
    expect(runJs).toHaveBeenCalledTimes(2);
  });
});

describe("printResult", () => {
  it("cuts between rows and says how to go on", () => {
    const text = printResult("r1", {
      ...result,
      rows: Array.from({ length: 80 }, (_, i) => [`/${"x".repeat(300)}`, i]),
      more: true,
      notes: ["A note."],
    });
    expect(text.length).toBeLessThan(6_800);
    expect(text).toMatch(/Rows 1-\d+ of 80\. More: show r1 --from \d+/);
    expect(text).toContain("Only the largest 80; there are more.");
    expect(text).toContain("Do not add up across rows: sessions.");
    expect(text).toMatch(/A note\.$/);
  });

  it("keeps names on one line", () => {
    const text = printResult("r1", {
      ...result,
      rows: [["a\nr9 | 5 b", null]],
    });
    expect(text.split("\n")).toHaveLength(4);
    expect(text).toContain("a r9 | 5 b | -");
    expect(printResult("r1", result)).toContain("(no data)");
  });
});

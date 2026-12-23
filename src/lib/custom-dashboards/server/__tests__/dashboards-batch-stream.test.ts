// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canvasSavedCardBatchRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  type InvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

const batch = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/custom-dashboards/server/canvas-card-batch", () => ({
  readCanvasCardBatch: batch.read,
}));

const dashboardId = "00000000-0000-4000-8000-000000000006";
const fast = { cardId: "fast", data: { status: "ok", marker: "fast" } };
const slow = { cardId: "slow", data: { status: "ok", marker: "slow" } };
type OnItem = (item: unknown) => void;

let db: DatabaseSync;
let env: Env;

beforeEach(() => {
  batch.read.mockReset();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('owner','owner@example.test','owner','user');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','owner');
    INSERT INTO sites(id,team_id,name,domain) VALUES ('a','t','A','a.test');`);
  const saved = dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { comparison: { mode: "off" } },
    layout: { baseColumns: 6, items: [] },
    cards: [],
  });
  db.prepare(
    "INSERT INTO dashboards (id,owner_user_id,team_id,visibility,name,config_json,config_version) VALUES (?,'owner','t','team','Stream',?,2)",
  ).run(dashboardId, JSON.stringify(saved));
  env = {
    DB: createSqliteD1Database(db, { preparedSql: [], bindings: [] }),
    MAIN_SECRET: "local-canvas-test-only",
  } as Env;
});
afterEach(() => db.close());

function request(accept?: string) {
  return handleDashboards(
    new Request(
      "https://app.test" +
        canvasSavedCardBatchRequest(dashboardId, ["fast", "slow"], {}),
      accept ? { headers: { accept } } : undefined,
    ),
    env,
    {
      session: {
        userId: "owner",
        username: "owner",
        displayName: "owner",
        systemRole: "user",
        exp: 9_999_999_999,
      },
      dashboardId,
    },
  );
}

async function readLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { text: string },
) {
  const decoder = new TextDecoder();
  while (!state.text.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("stream ended early");
    state.text += decoder.decode(chunk.value);
  }
  const index = state.text.indexOf("\n");
  const line = state.text.slice(0, index);
  state.text = state.text.slice(index + 1);
  return JSON.parse(line) as unknown;
}

describe("progressive saved-card batch response", () => {
  it("writes a fast card before a slow sibling settles, then the terminal line", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    batch.read.mockImplementation(
      async (
        _config: unknown,
        ids: readonly string[],
        _read: unknown,
        options: { onItem: OnItem },
      ) => {
        expect(ids).toEqual(["fast", "slow"]);
        options.onItem(fast);
        await gate;
        options.onItem(slow);
        return [fast, slow];
      },
    );
    const response = await request("application/x-ndjson");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/x-ndjson; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    const reader = response.body!.getReader();
    const state = { text: "" };
    await expect(readLine(reader, state)).resolves.toEqual(fast);
    release();
    await expect(readLine(reader, state)).resolves.toEqual(slow);
    await expect(readLine(reader, state)).resolves.toEqual({ done: true });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });

  it("keeps the JSON batch unchanged unless NDJSON is accepted", async () => {
    batch.read.mockResolvedValue([fast]);
    for (const accept of [undefined, "application/json", "*/*"]) {
      const response = await request(accept);
      expect(response.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      expect(await response.json()).toMatchObject({ cards: [fast] });
    }
    expect(batch.read).toHaveBeenCalledWith(
      expect.anything(),
      ["fast", "slow"],
      expect.any(Function),
      { onItem: undefined },
    );
  });

  it("ends a stream that failed after starting with a terminal error line and logs it", async () => {
    const failure = new Error("provider down");
    batch.read.mockImplementation(
      async (
        _c: unknown,
        _i: unknown,
        _r: unknown,
        options: { onItem: OnItem },
      ) => {
        options.onItem(fast);
        throw failure;
      },
    );
    const logger = {
      error: vi.fn(),
      track: vi.fn((promise: Promise<unknown>) => promise),
    };
    const response = await runWithInvocationLogger(
      logger as unknown as InvocationLogger,
      () => request("application/x-ndjson"),
    );
    expect(response.status).toBe(200);
    const lines = (await response.text())
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([
      fast,
      { done: true, error: { status: 500, code: "request_failed" } },
    ]);
    expect(logger.track).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(
      "dashboards.batch_stream_failed",
      expect.objectContaining({ errorMessage: "provider down" }),
    );
  });

  it("stops writing quietly once the client cancels the stream", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished!: Promise<unknown>;
    batch.read.mockImplementation(
      (_c: unknown, _i: unknown, _r: unknown, options: { onItem: OnItem }) =>
        (finished = (async () => {
          await gate;
          options.onItem(slow);
          return [slow];
        })()),
    );
    const response = await request("application/x-ndjson");
    await response.body!.cancel();
    release();
    await expect(finished).resolves.toEqual([slow]);
    // Let the terminal write and close run against the cancelled stream.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

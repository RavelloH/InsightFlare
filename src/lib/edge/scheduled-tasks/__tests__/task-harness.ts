import { DatabaseSync } from "node:sqlite";

import { vi } from "vitest";

import {
  type TaskRunner as TaskRunnerClass,
  type TaskStartInput,
} from "@/lib/edge/scheduled-tasks/task-runner";
import type { Env } from "@/lib/edge/types";

type Binding = string | number | null;

/** The schedule and run tables on a real SQLite engine, with a call log. */
export class FakeD1Database {
  readonly db = new DatabaseSync(":memory:");
  readonly calls: Array<{ method: "all" | "run"; sql: string }> = [];
  failNextUpdate = false;

  constructor() {
    this.db.exec(`
      CREATE TABLE scheduled_task_schedule_state (
        task_key TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER NOT NULL,
        schedule_json TEXT NOT NULL DEFAULT '{}',
        schedule_anchor_at INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        claim_token TEXT,
        claim_expires_at INTEGER,
        last_error TEXT,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE scheduled_task_runs (
        id TEXT PRIMARY KEY, status TEXT, started_at_ms INTEGER,
        finished_at_ms INTEGER, duration_ms INTEGER, error_name TEXT,
        error_message TEXT
      );
    `);
  }

  prepare(sql: string) {
    const statement = (...bindings: Binding[]) => ({
      all: async <T>() => {
        this.calls.push({ method: "all", sql });
        return {
          results: this.db
            .prepare(sql)
            .all(...bindings)
            .map((row) => ({ ...row }) as T),
        };
      },
      first: async <T>() => {
        this.calls.push({ method: "all", sql });
        const row = this.db.prepare(sql).get(...bindings);
        return row ? ({ ...row } as T) : null;
      },
      run: async () => {
        this.calls.push({ method: "run", sql });
        if (this.failNextUpdate && sql.includes("UPDATE")) {
          this.failNextUpdate = false;
          throw new Error("database unavailable");
        }
        return {
          meta: {
            changes: Number(this.db.prepare(sql).run(...bindings).changes),
          },
        };
      },
    });
    return { bind: statement, ...statement() };
  }

  updates() {
    return this.calls.filter(
      ({ method, sql }) => method === "run" && sql.includes("UPDATE"),
    );
  }

  state(key: string) {
    return {
      ...this.db
        .prepare(
          "SELECT * FROM scheduled_task_schedule_state WHERE task_key = ?",
        )
        .get(key),
    };
  }

  seed(key: string, nextRunAt: number, enabled = 1) {
    this.db
      .prepare(
        "INSERT INTO scheduled_task_schedule_state (task_key, enabled, next_run_at) VALUES (?, ?, ?)",
      )
      .run(key, enabled, nextRunAt);
  }

  close() {
    this.db.close();
  }
}

class FakeStorage {
  readonly values = new Map<string, unknown>();
  alarmAt: number | null = null;

  async get(key: string) {
    return structuredClone(this.values.get(key));
  }
  async put(key: string, value: unknown) {
    this.values.set(key, structuredClone(value));
  }
  async getAlarm() {
    return this.alarmAt;
  }
  async setAlarm(at: number) {
    this.alarmAt = at;
  }
}

/** One TaskRunner per name, with alarms that the test fires. */
export class FakeTaskRunners {
  private readonly instances = new Map<
    string,
    { runner: TaskRunnerClass; storage: FakeStorage }
  >();
  private env!: Env;

  constructor(private readonly TaskRunner: typeof TaskRunnerClass) {}

  attach(d1: FakeD1Database): Env {
    this.env = {
      DB: d1,
      TASK_RUNNER_DO: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          start: (input: TaskStartInput) =>
            this.instance(name).runner.start(input),
          stop: () => this.instance(name).runner.stop(),
        }),
      },
    } as unknown as Env;
    return this.env;
  }

  instance(name: string) {
    let instance = this.instances.get(name);
    if (!instance) {
      instance = this.create(new FakeStorage());
      this.instances.set(name, instance);
    }
    return instance;
  }

  /** A new instance on the same storage, as after a crash or deployment. */
  restart(name: string) {
    const instance = this.create(this.instance(name).storage);
    this.instances.set(name, instance);
    return instance;
  }

  /** Fires the alarms that are due, in the order the instances were made. */
  async settle() {
    for (const { runner, storage } of [...this.instances.values()]) {
      while (storage.alarmAt !== null && storage.alarmAt <= Date.now()) {
        storage.alarmAt = null;
        await runner.alarm();
      }
    }
  }

  private create(storage: FakeStorage) {
    const state = { storage, waitUntil: vi.fn() };
    return {
      storage,
      runner: new this.TaskRunner(
        state as unknown as DurableObjectState,
        this.env,
      ),
    };
  }
}

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import {
  D1Harness,
  DurableSqlHarness,
} from "@/lib/edge/ingest/__tests__/v2-harness";
import { VISIT_D1_COLUMNS } from "@/lib/edge/ingest/sql";
import { applyEpochLine, writeEpochLine } from "@/lib/edge/ingest/v2/control";
import { D1CursorConsumer } from "@/lib/edge/ingest/v2/d1-consumer";
import { planD1Flush } from "@/lib/edge/ingest/v2/d1-planner";
import { consumeDependencies } from "@/lib/edge/ingest/v2/dependency-consumer";
import type { CoreLine } from "@/lib/edge/ingest/v2/lines";
import { recoverCoreState } from "@/lib/edge/ingest/v2/recovery";
import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  makeStreamBatchPlan,
  registerStreamEpoch,
  StreamEpochFencedError,
} from "@/lib/edge/ingest/v2/stream-receipt";
import {
  appendWalLine,
  initializeWalMeta,
  initializeWalSchema,
} from "@/lib/edge/ingest/v2/wal";
import type { NormalizedIdentify, NormalizedPageview } from "@/lib/edge/types";

function ready() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const state = createReducerState();
  const epoch = writeEpochLine(storage, state, 1);
  applyEpochLine(state, epoch);
  const d1 = new D1Harness();
  d1.db.exec("PRAGMA foreign_keys = ON");
  d1.db.exec("CREATE TABLE site_identities (site_pk INTEGER PRIMARY KEY)");
  d1.db.exec("INSERT INTO site_identities VALUES (1)");
  d1.db.exec(
    readFileSync(
      resolve(process.cwd(), "migrations/0049_create_ingest_streams.sql"),
      "utf8",
    ),
  );
  d1.db.exec("CREATE TABLE business (id INTEGER PRIMARY KEY)");
  const db = createDatabaseRuntime(d1 as unknown as D1Database);
  return { storage, state, d1, db };
}

function appendTick(
  storage: DurableSqlHarness,
  state: ReturnType<typeof createReducerState>,
) {
  const line: CoreLine = {
    s: state.seq + 1,
    t: state.seq + 1,
    k: "fin",
    ids: [],
    cold: [],
    sess: [],
  };
  applyCoreLine(state, line);
  appendWalLine(storage, line);
}

function appendPageview(
  storage: DurableSqlHarness,
  state: ReturnType<typeof createReducerState>,
  overrides: Partial<NormalizedPageview> = {},
) {
  const line: CoreLine = {
    s: state.seq + 1,
    t: overrides.receivedAt ?? 3,
    k: "pv",
    w: 30 * 60_000,
    r: {
      kind: "pageview",
      siteId: "site",
      visitId: "concurrent",
      visitorId: "visitor",
      sessionId: "session",
      previousVisitId: "",
      previousVisitStartedAt: null,
      startedAt: 3,
      receivedAt: 3,
      hostname: "example.com",
      pathname: "/",
      queryString: "",
      hashFragment: "",
      title: "",
      referrerUrl: "",
      referrerHost: "",
      utmSource: "",
      utmMedium: "",
      utmCampaign: "",
      utmTerm: "",
      utmContent: "",
      isEU: false,
      country: "",
      region: "",
      regionCode: "",
      city: "",
      continent: "",
      latitude: null,
      longitude: null,
      postalCode: "",
      metroCode: "",
      timezone: "",
      asOrganization: "",
      uaRaw: "",
      browser: "",
      browserVersion: "",
      os: "",
      osVersion: "",
      deviceType: "",
      screenWidth: null,
      screenHeight: null,
      language: "",
      userId: "",
      userName: "",
      ...overrides,
    } as NormalizedPageview,
  };
  applyCoreLine(state, line);
  appendWalLine(storage, line);
}

function appendIdentify(
  storage: DurableSqlHarness,
  state: ReturnType<typeof createReducerState>,
  overrides: Partial<NormalizedIdentify> & { visitId: string },
) {
  const receivedAt = overrides.receivedAt ?? state.seq + 10;
  const line: CoreLine = {
    s: state.seq + 1,
    t: receivedAt,
    k: "id",
    r: {
      kind: "identify",
      siteId: "site",
      userId: "",
      userName: "",
      receivedAt,
      ...overrides,
    } as NormalizedIdentify,
  };
  applyCoreLine(state, line);
  appendWalLine(storage, line);
}

function createVisitsTable(d1: D1Harness) {
  d1.db.exec(`
    CREATE TABLE visits (
      ${VISIT_D1_COLUMNS.map((column) =>
        column === "visit_id" ? "visit_id TEXT PRIMARY KEY" : `${column} BLOB`,
      ).join(",\n")}
    )
  `);
}

async function flushMainStream(input: {
  db: ReturnType<typeof createDatabaseRuntime>;
  storage: DurableSqlHarness;
  state: ReturnType<typeof createReducerState>;
  now: number;
}) {
  const consumer = new D1CursorConsumer();
  const planned = planD1Flush({
    storage: input.storage,
    state: input.state,
    sitePk: 1,
  });
  for (const batch of planned.batches) {
    await consumer.commit({
      db: input.db,
      storage: input.storage,
      state: input.state,
      plan: batch,
      now: () => input.now,
    });
  }
}

function plan(from: number, to: number) {
  return makeStreamBatchPlan({
    sitePk: 1,
    epoch: 1,
    from,
    to,
    business: [{ sql: "INSERT INTO business (id) VALUES (?)", bindings: [to] }],
  });
}

describe("LogDO D1 cursor consumer", () => {
  it("acks a fixed plan after a concurrent WAL append", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state); // seq 2
      await registerStreamEpoch(db, 1, 1);
      d1.beforeBatch = () => appendPageview(storage, state); // seq 3 while awaiting D1
      const outcome = await new D1CursorConsumer().commit({
        db,
        storage,
        state,
        plan: plan(1, 2),
        now: () => 4,
      });
      expect(outcome).toBe("committed");
      expect(state.cursor).toBe(2);
      expect(state.seq).toBe(4);
      expect(state.dirtyWatermark.get("concurrent")).toBe(3);
      const recovered = recoverCoreState(storage.restart()).state;
      expect(recovered.cursor).toBe(2);
      expect(recovered.dirtyWatermark.get("concurrent")).toBe(3);
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 2 },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("uses a receipt after the D1 response is lost and does not reapply SQL", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state);
      await registerStreamEpoch(db, 1, 1);
      d1.loseResponseAfterCommit = true;
      const outcome = await new D1CursorConsumer().commit({
        db,
        storage,
        state,
        plan: plan(1, 2),
        now: () => 3,
      });
      expect(outcome).toBe("receipt_recovered");
      expect(state.cursor).toBe(2);
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 2 },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("keeps the local cursor when the transaction rolls back", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state);
      await registerStreamEpoch(db, 1, 1);
      d1.failBeforeBatch = true;
      await expect(
        new D1CursorConsumer().commit({
          db,
          storage,
          state,
          plan: plan(1, 2),
          now: () => 3,
        }),
      ).rejects.toThrow("injected D1 outage");
      expect(state.cursor).toBe(0);
      expect(recoverCoreState(storage.restart()).state.cursor).toBe(0);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("recovers a durable D1 commit after local ack persistence fails", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state);
      await registerStreamEpoch(db, 1, 1);
      storage.db.exec(`CREATE TRIGGER fail_ack BEFORE UPDATE ON meta
        WHEN json_extract(new.v, '$.seq') = 3
        BEGIN SELECT RAISE(ABORT, 'ack_fault'); END`);
      const consumer = new D1CursorConsumer();
      const input = { db, storage, state, plan: plan(1, 2), now: () => 3 };
      await expect(consumer.commit(input)).rejects.toThrow("ack_fault");
      expect(state.cursor).toBe(0);
      expect(recoverCoreState(storage.restart()).state.cursor).toBe(0);
      storage.db.exec("DROP TRIGGER fail_ack");
      expect(await consumer.commit(input)).toBe("receipt_recovered");
      expect(state.cursor).toBe(2);
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 2 },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("fails closed when a newer epoch or partial receipt wins before commit", async () => {
    for (const outcome of ["fenced", "partial"] as const) {
      const { storage, state, d1, db } = ready();
      try {
        appendTick(storage, state);
        await registerStreamEpoch(db, 1, 1);
        d1.beforeBatch = () => {
          d1.db.exec(
            outcome === "fenced"
              ? "UPDATE ingest_streams SET epoch = 2 WHERE site_pk = 1"
              : "UPDATE ingest_streams SET to_seq = 1 WHERE site_pk = 1",
          );
        };
        const commitPromise = new D1CursorConsumer().commit({
          db,
          storage,
          state,
          plan: plan(1, 2),
          now: () => 3,
        });
        if (outcome === "fenced") {
          await expect(commitPromise).rejects.toBeInstanceOf(
            StreamEpochFencedError,
          );
        } else {
          await expect(commitPromise).rejects.toThrow("partially covers");
        }
        expect(state.cursor).toBe(0);
        expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([]);
      } finally {
        storage.close();
        d1.close();
      }
    }
  });

  it("prevents overlapping flushes while D1 is awaited", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state);
      await registerStreamEpoch(db, 1, 1);
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      d1.beforeBatch = () => wait;
      const consumer = new D1CursorConsumer();
      const input = { db, storage, state, plan: plan(1, 2), now: () => 3 };
      const first = consumer.commit(input);
      await expect(consumer.commit(input)).rejects.toThrow("already in flight");
      release();
      expect(await first).toBe("committed");
    } finally {
      storage.close();
      d1.close();
    }
  });
});

describe("LogDO D1 plan ownership validation", () => {
  it("refuses plans beyond the local head and refuses to acknowledge a batch after owner changes", async () => {
    const { storage, state, d1, db } = ready();
    try {
      appendTick(storage, state);
      const consumer = new D1CursorConsumer();
      await expect(
        consumer.commit({ db, storage, state, plan: plan(1, 3), now: () => 3 }),
      ).rejects.toThrow("no longer matches local cursor");
      expect(d1.batchCalls).toBe(0);
      await registerStreamEpoch(db, 1, 1);
      d1.beforeBatch = () => {
        applyEpochLine(state, writeEpochLine(storage, state, 3));
      };
      await expect(
        consumer.commit({ db, storage, state, plan: plan(1, 2), now: () => 4 }),
      ).rejects.toThrow("local cursor changed");
      expect(state.cursor).toBe(0);
      expect(state.epoch).toBe(2);
      expect(recoverCoreState(storage.restart()).state.epoch).toBe(2);
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 2 },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });
});

describe("LogDO D1 dependency consumer identity normalization", () => {
  it("normalizes cleared userId and userName to SQL NULL on pruned visits and matches local flush output", async () => {
    const { storage, state, d1, db } = ready();
    try {
      createVisitsTable(d1);
      await registerStreamEpoch(db, 1, 1);

      appendPageview(storage, state, {
        visitId: "visit-pruned",
        userId: "user-1",
        userName: "Ada",
        startedAt: 1_000,
        receivedAt: 1_000,
      });
      appendPageview(storage, state, {
        visitId: "visit-local",
        userId: "user-2",
        userName: "Grace",
        startedAt: 1_000,
        receivedAt: 1_000,
      });
      await flushMainStream({ db, storage, state, now: 2_000 });

      expect(
        d1.db
          .prepare(
            "SELECT visit_id, user_id, user_name FROM visits ORDER BY visit_id",
          )
          .all(),
      ).toEqual([
        { visit_id: "visit-local", user_id: "user-2", user_name: "Grace" },
        { visit_id: "visit-pruned", user_id: "user-1", user_name: "Ada" },
      ]);

      // Prune visit-pruned from Durable Object memory while keeping visit-local in memory.
      state.visits.delete("visit-pruned");
      state.coldDirectory.delete("visit-pruned");

      // Identity clear from POST /submit (clearUser: true) encodes userId: "" and userName: "" in WAL.
      appendIdentify(storage, state, {
        visitId: "visit-pruned",
        userId: "",
        userName: "",
        receivedAt: 3_000,
      });
      appendIdentify(storage, state, {
        visitId: "visit-local",
        userId: "",
        userName: "",
        receivedAt: 3_000,
      });
      await flushMainStream({ db, storage, state, now: 4_000 });

      const depResult = await consumeDependencies({
        db,
        storage,
        state,
        sitePk: 1,
        now: 70_000,
      });
      expect(depResult.resolved).toBe(1);
      expect(state.pendingIdentitiesByVisit.has("visit-pruned")).toBe(false);

      const localRow = d1.db
        .prepare("SELECT user_id, user_name FROM visits WHERE visit_id = ?")
        .get("visit-local");
      const prunedRow = d1.db
        .prepare("SELECT user_id, user_name FROM visits WHERE visit_id = ?")
        .get("visit-pruned");

      expect(prunedRow).toEqual({ user_id: null, user_name: null });
      expect(prunedRow).toEqual(localRow);
      expect(
        d1.db
          .prepare(
            "SELECT COUNT(*) AS identified FROM visits WHERE user_id IS NOT NULL",
          )
          .get(),
      ).toEqual({ identified: 0 });
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("writes exact non-empty userId and normalizes empty userName to NULL for deferred identify patches", async () => {
    const { storage, state, d1, db } = ready();
    try {
      createVisitsTable(d1);
      await registerStreamEpoch(db, 1, 1);

      appendPageview(storage, state, {
        visitId: "visit-deferred",
        userId: "",
        userName: "",
        startedAt: 1_000,
        receivedAt: 1_000,
      });
      await flushMainStream({ db, storage, state, now: 2_000 });

      state.visits.delete("visit-deferred");
      state.coldDirectory.delete("visit-deferred");

      appendIdentify(storage, state, {
        visitId: "visit-deferred",
        userId: "user-42",
        userName: "",
        receivedAt: 3_000,
      });
      await flushMainStream({ db, storage, state, now: 4_000 });

      const firstResult = await consumeDependencies({
        db,
        storage,
        state,
        sitePk: 1,
        now: 70_000,
      });
      expect(firstResult.resolved).toBe(1);
      expect(
        d1.db
          .prepare("SELECT user_id, user_name FROM visits WHERE visit_id = ?")
          .get("visit-deferred"),
      ).toEqual({ user_id: "user-42", user_name: null });

      appendIdentify(storage, state, {
        visitId: "visit-deferred",
        userId: "user-42",
        userName: "Ada Lovelace",
        receivedAt: 71_000,
      });
      await flushMainStream({ db, storage, state, now: 72_000 });

      const secondResult = await consumeDependencies({
        db,
        storage,
        state,
        sitePk: 1,
        now: 140_000,
      });
      expect(secondResult.resolved).toBe(1);
      expect(
        d1.db
          .prepare("SELECT user_id, user_name FROM visits WHERE visit_id = ?")
          .get("visit-deferred"),
      ).toEqual({ user_id: "user-42", user_name: "Ada Lovelace" });
    } finally {
      storage.close();
      d1.close();
    }
  });
});

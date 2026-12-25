import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type { DatabaseStatement } from "@/lib/db";
import { createDatabaseRuntime } from "@/lib/db";
import { D1Harness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  commitStreamBatch,
  makeStreamBatchPlan,
  resolveStreamReceipt,
  type StreamBatchPlan,
  streamRegistrationStatement,
} from "@/lib/edge/ingest/v2/stream-receipt";

function ready(): D1Harness {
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
  d1.db.exec(
    "CREATE TABLE business (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  return d1;
}

function prepared(d1: D1Harness, statement: DatabaseStatement) {
  return d1
    .prepare(statement.sql)
    .bind(...((statement.bindings ?? []) as Array<string | number | null>));
}

async function register(d1: D1Harness, epoch: number): Promise<void> {
  await prepared(d1, streamRegistrationStatement(1, epoch)).run();
}

async function commit(d1: D1Harness, plan: StreamBatchPlan): Promise<void> {
  await d1.batch(plan.statements.map((statement) => prepared(d1, statement)));
}

function plan(
  epoch: number,
  from: number,
  to: number,
  id: number,
): StreamBatchPlan {
  return makeStreamBatchPlan({
    sitePk: 1,
    epoch,
    from,
    to,
    business: [
      {
        sql: "INSERT INTO business (id, value) VALUES (?, ?)",
        bindings: [id, `value-${id}`],
      },
    ],
  });
}

function receipt(d1: D1Harness): { epoch: number; to_seq: number } {
  return d1.db
    .prepare("SELECT epoch, to_seq FROM ingest_streams WHERE site_pk = 1")
    .get() as { epoch: number; to_seq: number };
}

describe("LogDO D1 stream credential", () => {
  it("classifies receipt boundaries without skipping or repeating an interval", () => {
    const batch = plan(2, 3, 5, 1);
    expect(resolveStreamReceipt(batch, { epoch: 1, to_seq: 2 })).toEqual({
      kind: "needs_registration",
    });
    expect(resolveStreamReceipt(batch, { epoch: 2, to_seq: 2 })).toEqual({
      kind: "retry",
    });
    expect(resolveStreamReceipt(batch, { epoch: 2, to_seq: 4 })).toEqual({
      kind: "partial",
      nextFrom: 5,
    });
    expect(resolveStreamReceipt(batch, { epoch: 2, to_seq: 5 })).toEqual({
      kind: "covered",
      upto: 5,
    });
    expect(() => resolveStreamReceipt(batch, { epoch: 2, to_seq: 1 })).toThrow(
      "regressed",
    );
  });

  it("returns a transaction-local receipt after the business statements", async () => {
    const d1 = ready();
    try {
      await register(d1, 1);
      const result = await commitStreamBatch(
        createDatabaseRuntime(d1 as unknown as D1Database),
        plan(1, 1, 1, 1),
      );
      expect(result).toEqual({ epoch: 1, to_seq: 1 });
      expect(receipt(d1)).toEqual(result);
    } finally {
      d1.close();
    }
  });

  it("rejects duplicate intervals before any business statement and keeps the plan immutable", async () => {
    const d1 = ready();
    try {
      await register(d1, 1);
      const first = plan(1, 1, 2, 1);
      expect(Object.isFrozen(first)).toBe(true);
      expect(Object.isFrozen(first.statements[2]!.bindings)).toBe(true);
      await commit(d1, first);
      await expect(commit(d1, first)).rejects.toThrow("malformed JSON");
      expect(receipt(d1)).toEqual({ epoch: 1, to_seq: 2 });
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 1 },
      ]);
    } finally {
      d1.close();
    }
  });

  it("fences a late zombie and lets a new epoch catch up with an early one", async () => {
    const d1 = ready();
    try {
      await register(d1, 1);
      const zombie = plan(1, 1, 1, 1);
      await commit(d1, zombie); // old instance won before the new epoch registered
      await register(d1, 2);
      expect(receipt(d1)).toEqual({ epoch: 2, to_seq: 1 });
      expect(resolveStreamReceipt(plan(2, 1, 1, 2), receipt(d1))).toEqual({
        kind: "covered",
        upto: 1,
      });
      await expect(commit(d1, plan(1, 2, 2, 3))).rejects.toThrow(
        "malformed JSON",
      );
      await register(d1, 1); // registration cannot lower the fence
      expect(receipt(d1)).toEqual({ epoch: 2, to_seq: 1 });
      await commit(d1, plan(2, 2, 2, 2));
      expect(receipt(d1)).toEqual({ epoch: 2, to_seq: 2 });
      expect(
        d1.db.prepare("SELECT id FROM business ORDER BY id").all(),
      ).toEqual([{ id: 1 }, { id: 2 }]);
    } finally {
      d1.close();
    }
  });

  it("uses the receipt after an uncertain response without resending business SQL", async () => {
    const d1 = ready();
    try {
      await register(d1, 1);
      const first = plan(1, 1, 1, 1);
      d1.loseResponseAfterCommit = true;
      await expect(commit(d1, first)).rejects.toThrow("lost D1 response");
      expect(resolveStreamReceipt(first, receipt(d1))).toEqual({
        kind: "covered",
        upto: 1,
      });
      expect(d1.db.prepare("SELECT id FROM business").all()).toEqual([
        { id: 1 },
      ]);
    } finally {
      d1.close();
    }
  });

  it("rolls back credential advancement when business SQL fails", async () => {
    const d1 = ready();
    try {
      await register(d1, 1);
      await expect(commit(d1, plan(1, 1, 1, 1))).resolves.toBeUndefined();
      await expect(commit(d1, plan(1, 2, 2, 1))).rejects.toThrow();
      expect(receipt(d1)).toEqual({ epoch: 1, to_seq: 1 });
    } finally {
      d1.close();
    }
  });
});

describe("LogDO receipt validation failures", () => {
  it("rejects invalid credentials and stale registration", async () => {
    const d1 = ready();
    try {
      expect(() => streamRegistrationStatement(0, 1)).toThrow(
        "Invalid LogDO stream registration",
      );
      expect(() => plan(1, 2, 1, 1)).toThrow(
        "Invalid LogDO stream batch interval",
      );
      await register(d1, 2);
      const db = createDatabaseRuntime(d1 as unknown as D1Database);
      const { registerStreamEpoch, StreamEpochFencedError } =
        await import("@/lib/edge/ingest/v2/stream-receipt");
      await expect(registerStreamEpoch(db, 1, 1)).rejects.toThrow(
        StreamEpochFencedError,
      );
      await expect(registerStreamEpoch(db, 1, 1)).rejects.toMatchObject({
        name: "StreamEpochFencedError",
        sitePk: 1,
        localEpoch: 1,
        remoteEpoch: 2,
        remoteSeq: 0,
      });
      expect(receipt(d1)).toEqual({ epoch: 2, to_seq: 0 });
      // The caller must not acknowledge a response without the exact receipt.
      const invalid = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 2,
        from: 1,
        to: 1,
        business: [],
      });
      const truncated = {
        ...invalid,
        statements: invalid.statements.slice(0, -1),
      };
      await expect(commitStreamBatch(db, truncated)).rejects.toThrow(
        "committed receipt",
      );
      expect(receipt(d1)).toEqual({ epoch: 2, to_seq: 1 });
    } finally {
      d1.close();
    }
  });
});

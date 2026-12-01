import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  appendWalLine,
  decodeBlock,
  initializeWalMeta,
  initializeWalSchema,
  readLegacyEventRecord,
  readWalMeta,
  readWalRange,
  WAL_TARGET_BYTES,
} from "@/lib/edge/ingest/v2/wal";

function ready(): DurableSqlHarness {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  return storage;
}

describe("LogDO WAL", () => {
  it("fails closed on invalid ranges, block envelopes and event references", () => {
    const storage = ready();
    try {
      expect(initializeWalMeta(storage)?.seq).toBe(0);
      expect(() => readWalRange(storage, 0, 1, 1)).toThrow("Invalid");
      expect(() => readWalRange(storage, 1, 1, 0)).toThrow("budget");
      expect(readWalRange(storage, 1, 0, 1).lines).toEqual([]);
      expect(() => readWalRange(storage, 1, 1, 1)).toThrow("Missing");
      expect(() => decodeBlock({ first: 1, p: "{}" })).toThrow("Unterminated");
      expect(() => decodeBlock({ first: 2, p: '{"s":1}\n' })).toThrow(
        "key mismatch",
      );
      expect(() => decodeBlock({ first: 1, p: '{"s":1}\n{"s":3}\n' })).toThrow(
        "sequence gap",
      );
      appendWalLine(storage, { s: 1, t: 1, k: "q", qs: 1, err: "bad" });
      expect(() => readLegacyEventRecord(storage, 1, "event")).toThrow(
        "Invalid LogDO event reference",
      );
    } finally {
      storage.close();
    }
  });

  it("rejects corrupt WAL metadata before replay or append", () => {
    const storage = ready();
    try {
      storage.sql.exec("UPDATE meta SET v = ? WHERE k = 0", "{}").toArray();
      expect(() => readWalMeta(storage)).toThrow("Invalid LogDO WAL metadata");
    } finally {
      storage.close();
    }
  });

  it("atomically appends and reads a bounded range after restart", () => {
    const storage = ready();
    try {
      for (let s = 1; s <= 100; s += 1) {
        appendWalLine(storage, { s, t: s, k: "q", qs: s, err: `row-${s}` });
      }
      const restarted = storage.restart();
      expect(readWalMeta(restarted)?.seq).toBe(100);
      const first = readWalRange(restarted, 37, 100, 32);
      expect(first.lines.map((line) => line.s)).toEqual(
        Array.from({ length: 32 }, (_, i) => i + 37),
      );
      expect(first.nextSeq).toBe(69);
      const second = readWalRange(restarted, first.nextSeq, 100, 32);
      expect(second.nextSeq).toBe(101);
      expect(first.blocksRead).toBeLessThanOrEqual(2);
    } finally {
      storage.close();
    }
  });

  it("uses UTF-8 size and isolates a valid oversized line", () => {
    const storage = ready();
    try {
      appendWalLine(storage, {
        s: 1,
        t: 1,
        k: "q",
        qs: 1,
        err: "é".repeat(32_000),
      });
      appendWalLine(storage, {
        s: 2,
        t: 2,
        k: "q",
        qs: 2,
        err: "é".repeat(40_000),
      });
      appendWalLine(storage, { s: 3, t: 3, k: "q", qs: 3, err: "small" });
      const blocks = storage.sql
        .exec("SELECT first, p FROM wal ORDER BY first")
        .toArray();
      expect(blocks.map((block) => block.first)).toEqual([1, 2, 3]);
      expect(
        new TextEncoder().encode(String(blocks[1]!.p)).byteLength,
      ).toBeGreaterThan(WAL_TARGET_BYTES);
      expect(
        readWalRange(storage, 2, 3, 10).lines.map((line) => line.s),
      ).toEqual([2, 3]);
    } finally {
      storage.close();
    }
  });

  it("rejects a duplicate sequence without changing durable state", () => {
    const storage = ready();
    try {
      appendWalLine(storage, { s: 1, t: 1, k: "epoch", e: 1 });
      expect(() =>
        appendWalLine(storage, { s: 1, t: 2, k: "epoch", e: 2 }),
      ).toThrow("Noncontiguous");
      expect(readWalMeta(storage)?.seq).toBe(1);
      expect(readWalRange(storage, 1, 1, 10).lines).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  it("rolls back a block append if the metadata update fails", () => {
    const storage = ready();
    try {
      storage.db.exec(`
        CREATE TRIGGER reject_meta BEFORE UPDATE ON meta
        BEGIN SELECT RAISE(ABORT, 'meta_fault'); END
      `);
      expect(() =>
        appendWalLine(storage, { s: 1, t: 1, k: "epoch", e: 1 }),
      ).toThrow("meta_fault");
      expect(readWalMeta(storage)?.seq).toBe(0);
      expect(storage.sql.exec("SELECT first FROM wal").toArray()).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("detects missing and malformed blocks instead of silently skipping", () => {
    const storage = ready();
    try {
      appendWalLine(storage, { s: 1, t: 1, k: "epoch", e: 1 });
      appendWalLine(storage, { s: 2, t: 2, k: "epoch", e: 2 });
      storage.sql
        .exec(
          "UPDATE wal SET p = ? WHERE first = 1",
          '{"s":1,"t":1,"k":"epoch","e":1}\n',
        )
        .toArray();
      expect(() => readWalRange(storage, 1, 2, 10)).toThrow(
        "Missing LogDO WAL seq 2",
      );
    } finally {
      storage.close();
    }
  });
});

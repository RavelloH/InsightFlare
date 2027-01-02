import { DurableObject } from "cloudflare:workers";

import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";

import { encodeRequestBlocks } from "./blocks";
import { clearAiBufferRecovery, registerAiBufferRecovery } from "./lifecycle";
import {
  AI_REQUEST_LIMITS,
  type AiRequestResult,
  type BufferedAiRequest,
  type BufferInput,
  DEDUP_MS,
  HOUR_MS,
  occurredAtIsAllowed,
  skippedAiRequest,
} from "./protocol";
import { publishServerBatch, recordServerHourIssue } from "./store";

export const AI_REQUEST_BUFFER_RETRY_SECONDS = 30;
const halfHour = HOUR_MS / 2;
const recoveryGraceMs = 5 * 60_000;
const maxPendingRows = 10_000;
const maxPendingBytes = 12 * 1024 * 1024;
const maxRetainedRows = 700_000;
const retirementBatchSize = 500;
const retirementDelayMs = 60_000;
const encoder = new TextEncoder();

class BufferFullError extends Error {}

type BufferIdentity = { site_pk: number; generation: number };
type BatchRecord = { hour: number; low_seq: number; high_seq: number };

export class AiRequestBuffer extends DurableObject<Env> {
  private readonly storage: DurableObjectStorage;
  private readonly sql: SqlStorage;
  private recoveryRegistered = false;
  private publishing = false;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.storage = state.storage;
    this.sql = state.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS ai_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, " +
        "fingerprint TEXT NOT NULL, received_at INTEGER NOT NULL, hour INTEGER NOT NULL, payload TEXT, " +
        "size INTEGER NOT NULL DEFAULT 0); " +
        "CREATE INDEX IF NOT EXISTS ai_queue_pending ON ai_queue (seq) WHERE payload IS NOT NULL; " +
        "CREATE INDEX IF NOT EXISTS ai_queue_expiry ON ai_queue (received_at) WHERE payload IS NULL; " +
        "CREATE TABLE IF NOT EXISTS ai_buffer_site (id INTEGER PRIMARY KEY CHECK (id = 1), site_pk INTEGER NOT NULL, " +
        "retained_rows INTEGER NOT NULL DEFAULT 0, pending_rows INTEGER NOT NULL DEFAULT 0, pending_bytes INTEGER NOT NULL DEFAULT 0); " +
        "CREATE TABLE IF NOT EXISTS ai_buffer_generation (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL); " +
        "CREATE TABLE IF NOT EXISTS ai_buffer_closed (id INTEGER PRIMARY KEY CHECK (id = 1)); " +
        "CREATE TABLE IF NOT EXISTS ai_quarantined_hours (hour INTEGER PRIMARY KEY); " +
        "CREATE TABLE IF NOT EXISTS ai_frozen_batch (id INTEGER PRIMARY KEY CHECK (id = 1), hour INTEGER NOT NULL, " +
        "low_seq INTEGER NOT NULL, high_seq INTEGER NOT NULL)",
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 404 });
    switch (new URL(request.url).pathname) {
      case "/close": {
        const empty = await this.ctx.blockConcurrencyWhile(() => this.close());
        return new Response(null, { status: empty ? 204 : 202 });
      }
      case "/recover": {
        const identity = await request.json<BufferIdentity>();
        await this.ctx.blockConcurrencyWhile(async () => {
          if (!this.closed() && this.firstPublishable())
            await this.armEarlier(Date.now() + 1);
          else
            await clearAiBufferRecovery(
              createDatabaseRuntime(this.env.DB),
              identity,
            );
        });
        return new Response(null, { status: 204 });
      }
      case "/retry-hour": {
        const { hour } = await request.json<{ hour: number }>();
        return this.ctx.blockConcurrencyWhile(() => this.retryHour(hour));
      }
      case "/append": {
        const input = await request.json<BufferInput>();
        return this.ctx.blockConcurrencyWhile(() => this.accept(input));
      }
      default:
        return new Response(null, { status: 404 });
    }
  }

  private async accept(input: BufferInput): Promise<Response> {
    if (this.closed()) return new Response(null, { status: 404 });
    const identity = this.identity();
    if (
      identity &&
      (identity.site_pk !== input.sitePk ||
        identity.generation !== input.generation)
    )
      return new Response(null, { status: 404 });

    const pending =
      this.sql
        .exec<{ pending_rows: number }>(
          "SELECT pending_rows FROM ai_buffer_site WHERE id = 1",
        )
        .toArray()[0]?.pending_rows ?? 0;
    const deadline =
      pending >= AI_REQUEST_LIMITS.items
        ? Date.now() + 1
        : (Math.floor(input.receivedAt / halfHour) + 1) * halfHour;
    if (
      pending ||
      input.candidates.some(
        ({ request, occurredAt }) =>
          request !== null &&
          occurredAtIsAllowed(occurredAt, input.receivedAt, input.resetAt),
      )
    ) {
      // Arm before committing so even a lost reply leaves a recoverable queue.
      await this.armEarlier(deadline);
    }
    let results: AiRequestResult[];
    try {
      results = this.storage.transactionSync(() => this.append(input));
    } catch (error) {
      if (!(error instanceof BufferFullError)) throw error;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": String(AI_REQUEST_BUFFER_RETRY_SECONDS) },
      });
    }
    if (!this.recoveryRegistered && this.firstPublishable()) {
      this.recoveryRegistered = await registerAiBufferRecovery(
        createDatabaseRuntime(this.env.DB),
        {
          sitePk: input.sitePk,
          generation: input.generation,
          after: Math.max(deadline, Date.now()) + recoveryGraceMs,
        },
      );
      if (!this.recoveryRegistered) {
        await this.close();
        return new Response(null, { status: 404 });
      }
    }
    return Response.json(results);
  }

  private async retryHour(hour: number): Promise<Response> {
    const identity = this.identity();
    if (!identity || this.closed()) return new Response(null, { status: 404 });
    const blocked = this.sql
      .exec("SELECT hour FROM ai_quarantined_hours WHERE hour = ?", hour)
      .toArray()[0];
    if (!blocked) return new Response(null, { status: 409 });
    const deadline = Date.now() + 1;
    const recovered = await registerAiBufferRecovery(
      createDatabaseRuntime(this.env.DB),
      {
        sitePk: identity.site_pk,
        generation: identity.generation,
        after: deadline + recoveryGraceMs,
      },
    );
    if (!recovered) {
      await this.close();
      return new Response(null, { status: 404 });
    }
    await this.armEarlier(deadline);
    this.recoveryRegistered = true;
    this.sql.exec("DELETE FROM ai_quarantined_hours WHERE hour = ?", hour);
    return new Response(null, { status: 204 });
  }

  private closed(): boolean {
    return (
      this.sql.exec("SELECT id FROM ai_buffer_closed").toArray().length > 0
    );
  }

  private identity(): BufferIdentity | undefined {
    return this.sql
      .exec<BufferIdentity>(
        "SELECT site_pk, COALESCE((SELECT generation FROM ai_buffer_generation), 1) AS generation " +
          "FROM ai_buffer_site WHERE id = 1",
      )
      .toArray()[0];
  }

  private async close(): Promise<boolean> {
    const empty = this.storage.transactionSync(() => {
      this.sql.exec(
        "DELETE FROM ai_frozen_batch; DELETE FROM ai_quarantined_hours; " +
          "DELETE FROM ai_buffer_site; DELETE FROM ai_buffer_generation; INSERT OR IGNORE INTO ai_buffer_closed VALUES (1)",
      );
      const pending = this.sql
        .exec(
          "DELETE FROM ai_queue WHERE seq IN (SELECT seq FROM ai_queue WHERE payload IS NOT NULL " +
            "ORDER BY seq LIMIT ?) RETURNING seq",
          retirementBatchSize,
        )
        .toArray().length;
      if (pending < retirementBatchSize)
        this.sql.exec(
          "DELETE FROM ai_queue WHERE seq IN (SELECT seq FROM ai_queue ORDER BY seq LIMIT ?)",
          retirementBatchSize - pending,
        );
      return (
        this.sql.exec("SELECT seq FROM ai_queue LIMIT 1").toArray().length === 0
      );
    });
    this.recoveryRegistered = false;
    if (empty) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(Date.now() + retirementDelayMs);
    return empty;
  }

  private async armEarlier(deadline: number): Promise<void> {
    const scheduled = await this.storage.getAlarm();
    if (scheduled === null || scheduled > deadline)
      await this.storage.setAlarm(deadline);
  }

  private append({
    sitePk,
    generation,
    resetAt,
    receivedAt,
    candidates,
  }: BufferInput): AiRequestResult[] {
    const site = this.sql
      .exec<{
        retained_rows: number;
        pending_rows: number;
        pending_bytes: number;
      }>(
        "SELECT retained_rows, pending_rows, pending_bytes FROM ai_buffer_site WHERE id = 1",
      )
      .toArray()[0];
    let pendingRows = site?.pending_rows ?? 0;
    let pendingBytes = site?.pending_bytes ?? 0;
    let retainedRows = site?.retained_rows ?? 0;
    let changed = false;

    const results = candidates.map((candidate): AiRequestResult => {
      const { index, requestId, fingerprint, occurredAt, request } = candidate;
      const existing = this.sql
        .exec<{ fingerprint: string; received_at: number; pending: number }>(
          "SELECT fingerprint, received_at, payload IS NOT NULL AS pending FROM ai_queue WHERE request_id = ?",
          requestId,
        )
        .toArray()[0];
      if (
        existing &&
        (existing.pending || existing.received_at > receivedAt - DEDUP_MS)
      )
        return existing.fingerprint === fingerprint
          ? { index, requestId, status: "duplicate" }
          : { index, requestId, status: "rejected", error: "conflict" };

      if (!request || !occurredAtIsAllowed(occurredAt, receivedAt, resetAt))
        return skippedAiRequest(candidate, receivedAt, resetAt);

      const payload = JSON.stringify(request);
      const size = encoder.encode(payload).length;
      if (
        pendingRows >= maxPendingRows ||
        pendingBytes + size > maxPendingBytes ||
        (retainedRows >= maxRetainedRows && !existing)
      )
        throw new BufferFullError();
      if (existing) {
        this.sql.exec("DELETE FROM ai_queue WHERE request_id = ?", requestId);
        retainedRows--;
      }
      this.sql.exec(
        "INSERT INTO ai_queue (request_id, fingerprint, received_at, hour, payload, size) VALUES (?, ?, ?, ?, ?, ?)",
        requestId,
        fingerprint,
        receivedAt,
        Math.floor((occurredAt ?? receivedAt) / HOUR_MS),
        payload,
        size,
      );
      pendingRows++;
      pendingBytes += size;
      retainedRows++;
      changed = true;
      return { index, requestId, status: "accepted" };
    });
    if (changed) {
      if (!site)
        this.sql.exec(
          "INSERT INTO ai_buffer_generation VALUES (1, ?)",
          generation,
        );
      this.sql.exec(
        "INSERT INTO ai_buffer_site (id, site_pk, retained_rows, pending_rows, pending_bytes) VALUES (1, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET retained_rows = excluded.retained_rows, pending_rows = excluded.pending_rows, " +
          "pending_bytes = excluded.pending_bytes",
        sitePk,
        retainedRows,
        pendingRows,
        pendingBytes,
      );
    }
    return results;
  }

  async alarm(): Promise<void> {
    if (this.publishing) return;
    this.publishing = true;
    try {
      if (this.closed())
        await this.ctx.blockConcurrencyWhile(() => this.close());
      else await this.flush();
    } finally {
      this.publishing = false;
    }
  }

  private async flush(): Promise<void> {
    // A retry remains armed while the external transaction is in flight.
    await this.ctx.blockConcurrencyWhile(() =>
      this.armEarlier(Date.now() + AI_REQUEST_BUFFER_RETRY_SECONDS * 1000),
    );
    const db = createDatabaseRuntime(this.env.DB);
    const identity = this.identity();
    const batch = this.storage.transactionSync(() => this.freeze());
    if (identity && batch) {
      const rows = this.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM ai_queue WHERE hour = ? AND seq BETWEEN ? AND ? AND payload IS NOT NULL ORDER BY seq",
          batch.hour,
          batch.low_seq,
          batch.high_seq,
        )
        .toArray();
      const receipt = {
        sitePk: identity.site_pk,
        generation: identity.generation,
        batchId: batch.low_seq,
        hour: batch.hour,
      };
      const result = await publishServerBatch(db, {
        ...receipt,
        blocks: encodeRequestBlocks(
          rows.map(({ payload }) => JSON.parse(payload) as BufferedAiRequest),
        ),
      });
      if (result === "site_closed") {
        await this.ctx.blockConcurrencyWhile(() => this.close());
        return;
      }
      if (result === "batch_conflict") {
        await recordServerHourIssue(db, receipt);
        if (!this.closed())
          this.storage.transactionSync(() => {
            this.sql.exec(
              "INSERT OR IGNORE INTO ai_quarantined_hours VALUES (?)",
              batch.hour,
            );
            this.sql.exec("DELETE FROM ai_frozen_batch WHERE id = 1");
          });
      } else if (!this.closed()) {
        this.storage.transactionSync(() => this.complete(batch));
      }
    }

    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.closed()) return;
      this.storage.transactionSync(() => this.expire());
      if (this.firstPublishable()) {
        await this.storage.setAlarm(Date.now() + 1);
        return;
      }
      const expiry = this.sql
        .exec<{ received_at: number }>(
          "SELECT received_at FROM ai_queue WHERE payload IS NULL ORDER BY received_at LIMIT 1",
        )
        .toArray()[0];
      if (expiry)
        await this.storage.setAlarm(
          Math.max(Date.now() + 1, expiry.received_at + DEDUP_MS),
        );
      else await this.storage.deleteAlarm();
      if (identity) {
        await clearAiBufferRecovery(db, identity);
        this.recoveryRegistered = false;
      }
    });
  }

  private firstPublishable(): { seq: number; hour: number } | undefined {
    return this.sql
      .exec<{ seq: number; hour: number }>(
        "SELECT seq, hour FROM ai_queue q WHERE payload IS NOT NULL AND " +
          "NOT EXISTS (SELECT 1 FROM ai_quarantined_hours h WHERE h.hour = q.hour) ORDER BY seq LIMIT 1",
      )
      .toArray()[0];
  }

  private freeze(): BatchRecord | undefined {
    const current = this.sql
      .exec<BatchRecord>("SELECT hour, low_seq, high_seq FROM ai_frozen_batch")
      .toArray()[0];
    if (current) return current;
    const first = this.firstPublishable();
    if (!first) return undefined;
    const end = this.sql
      .exec<{ seq: number }>(
        "SELECT seq FROM ai_queue WHERE payload IS NOT NULL AND hour = ? AND seq >= ? ORDER BY seq LIMIT ?",
        first.hour,
        first.seq,
        AI_REQUEST_LIMITS.items,
      )
      .toArray()
      .at(-1)!;
    this.sql.exec(
      "INSERT INTO ai_frozen_batch VALUES (1, ?, ?, ?)",
      first.hour,
      first.seq,
      end.seq,
    );
    return { hour: first.hour, low_seq: first.seq, high_seq: end.seq };
  }

  private complete(batch: BatchRecord): void {
    const bindings = [batch.hour, batch.low_seq, batch.high_seq] as const;
    const predicate =
      "hour = ? AND seq BETWEEN ? AND ? AND payload IS NOT NULL";
    const removed = this.sql
      .exec<{ rows: number; bytes: number }>(
        "SELECT COUNT(*) AS rows, COALESCE(SUM(size), 0) AS bytes FROM ai_queue WHERE " +
          predicate,
        ...bindings,
      )
      .one();
    this.sql.exec(
      "UPDATE ai_queue SET payload = NULL, size = 0 WHERE " + predicate,
      ...bindings,
    );
    this.sql.exec(
      "UPDATE ai_buffer_site SET pending_rows = pending_rows - ?, pending_bytes = pending_bytes - ? WHERE id = 1",
      removed.rows,
      removed.bytes,
    );
    this.sql.exec("DELETE FROM ai_frozen_batch WHERE id = 1");
  }

  private expire(): void {
    const cutoff = Date.now() - DEDUP_MS;
    const deleted = this.sql
      .exec(
        "DELETE FROM ai_queue WHERE seq IN (SELECT seq FROM ai_queue WHERE payload IS NULL AND received_at <= ? " +
          "ORDER BY received_at LIMIT 500) RETURNING seq",
        cutoff,
      )
      .toArray().length;
    if (deleted)
      this.sql.exec(
        "UPDATE ai_buffer_site SET retained_rows = retained_rows - ? WHERE id = 1",
        deleted,
      );
  }
}

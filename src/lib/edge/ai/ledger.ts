import type { AiUsageDay } from "@/lib/ai/config";

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;
/** A request that never reports back is charged its full estimate. */
export const RESERVATION_TTL_MS = 10 * 60_000;

/** Providers bill in different units, and each unit keeps its own account. */
export type AiUnit = "neurons";

export interface AiReservationInput {
  id: string;
  unit: AiUnit;
  userId: string;
  feature: string;
  model: string;
  estimate: number;
  dailyLimit: number;
  userDailyLimit: number;
}

export type AiReservationRefusal =
  "daily_limit" | "user_limit" | "provider_exhausted";

export type AiReservationResult =
  { ok: true } | { ok: false; reason: AiReservationRefusal };

export interface AiSettlement {
  id: string;
  /** Null when the provider did not report a cost: charge the estimate. */
  amount: number | null;
  inputTokens?: number;
  outputTokens?: number;
  /** The provider refused because its own allowance is used up. */
  providerExhausted?: boolean;
}

type ReservationRow = {
  id: string;
  day: string;
  unit: string;
  user_id: string;
  feature: string;
  model: string;
  estimate: number;
  created_at: number;
};

type UsageRow = {
  user_id: string;
  feature: string;
  model: string;
  amount: number;
  requests: number;
};

/** The calls the Durable Object offers for its ledger. */
export interface AiLedgerStub {
  reserveAiUsage(input: AiReservationInput): Promise<AiReservationResult>;
  settleAiUsage(input: AiSettlement): Promise<void>;
  readAiUsage(unit: AiUnit): Promise<AiUsageDay>;
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function tokenCount(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/**
 * One Durable Object per deployment holds this. Every AI request reserves its worst-case cost
 * here before it runs and settles the real cost afterwards, so concurrent
 * requests cannot pass the limits together. It stores totals only: never a
 * question, an answer or any analytics data.
 *
 * It lives in its own instance of the ingest class. A new class would need a
 * migration, which one version upload cannot combine with its binding and
 * which rules out a rollback.
 */
export class AiUsageLedger {
  constructor(private readonly storage: DurableObjectStorage) {
    const { sql } = storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS ai_reservations (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, unit TEXT NOT NULL,
      user_id TEXT NOT NULL, feature TEXT NOT NULL, model TEXT NOT NULL,
      estimate REAL NOT NULL, created_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
      day TEXT NOT NULL, unit TEXT NOT NULL, user_id TEXT NOT NULL,
      feature TEXT NOT NULL, model TEXT NOT NULL, amount REAL NOT NULL,
      input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (day, unit, user_id, feature, model)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS ai_exhausted (
      day TEXT NOT NULL, unit TEXT NOT NULL, PRIMARY KEY (day, unit)
    ) WITHOUT ROWID`);
  }

  reserve(input: AiReservationInput): AiReservationResult {
    if (!Number.isFinite(input.estimate) || input.estimate <= 0)
      throw new Error("invalid_ai_estimate");
    const now = Date.now();
    const day = utcDay(now);
    return this.storage.transactionSync((): AiReservationResult => {
      this.expire(now);
      if (this.isExhausted(day, input.unit))
        return { ok: false, reason: "provider_exhausted" };
      const total = this.committed(day, input.unit);
      if (total + input.estimate > input.dailyLimit)
        return { ok: false, reason: "daily_limit" };
      const own = this.committed(day, input.unit, input.userId);
      if (own + input.estimate > input.userDailyLimit)
        return { ok: false, reason: "user_limit" };
      this.storage.sql.exec(
        "INSERT INTO ai_reservations VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        input.id,
        day,
        input.unit,
        input.userId,
        input.feature,
        input.model,
        input.estimate,
        now,
      );
      return { ok: true };
    });
  }

  /** Safe to repeat: only the first settlement of a reservation counts. */
  settle(input: AiSettlement): void {
    this.storage.transactionSync(() => {
      const [row] = this.storage.sql
        .exec<ReservationRow>(
          "SELECT * FROM ai_reservations WHERE id = ?",
          input.id,
        )
        .toArray();
      if (!row) return;
      const amount =
        input.amount !== null &&
        Number.isFinite(input.amount) &&
        input.amount >= 0
          ? input.amount
          : row.estimate;
      this.charge(row, amount, input.inputTokens, input.outputTokens);
      if (input.providerExhausted)
        this.storage.sql.exec(
          "INSERT OR IGNORE INTO ai_exhausted VALUES (?, ?)",
          row.day,
          row.unit,
        );
    });
  }

  today(unit: AiUnit): AiUsageDay {
    const now = Date.now();
    const day = utcDay(now);
    return this.storage.transactionSync(() => {
      this.expire(now);
      const entries = this.storage.sql
        .exec<UsageRow>(
          "SELECT user_id, feature, model, amount, requests FROM ai_usage WHERE day = ? AND unit = ? ORDER BY amount DESC",
          day,
          unit,
        )
        .toArray()
        .map((row) => ({
          userId: row.user_id,
          feature: row.feature,
          model: row.model,
          neurons: row.amount,
          requests: row.requests,
        }));
      return {
        day,
        usedNeurons: this.sum("ai_usage", day, unit),
        reservedNeurons: this.sum("ai_reservations", day, unit),
        providerExhausted: this.isExhausted(day, unit),
        entries,
      };
    });
  }

  private isExhausted(day: string, unit: string): boolean {
    return (
      this.storage.sql
        .exec(
          "SELECT unit FROM ai_exhausted WHERE day = ? AND unit = ?",
          day,
          unit,
        )
        .toArray().length > 0
    );
  }

  private sum(
    table: "ai_usage" | "ai_reservations",
    day: string,
    unit: string,
    userId?: string,
  ): number {
    const column = table === "ai_usage" ? "amount" : "estimate";
    const query = `SELECT COALESCE(SUM(${column}), 0) AS total FROM ${table} WHERE day = ? AND unit = ?`;
    const [row] = (
      userId === undefined
        ? this.storage.sql.exec<{ total: number }>(query, day, unit)
        : this.storage.sql.exec<{ total: number }>(
            `${query} AND user_id = ?`,
            day,
            unit,
            userId,
          )
    ).toArray();
    return Number(row?.total ?? 0);
  }

  /** Settled plus reserved for one day, optionally for a single user. */
  private committed(day: string, unit: string, userId?: string): number {
    return (
      this.sum("ai_usage", day, unit, userId) +
      this.sum("ai_reservations", day, unit, userId)
    );
  }

  private charge(
    row: ReservationRow,
    amount: number,
    inputTokens?: number,
    outputTokens?: number,
  ): void {
    this.storage.sql.exec("DELETE FROM ai_reservations WHERE id = ?", row.id);
    this.storage.sql.exec(
      `INSERT INTO ai_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (day, unit, user_id, feature, model) DO UPDATE SET
         amount = amount + excluded.amount,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         requests = requests + 1`,
      row.day,
      row.unit,
      row.user_id,
      row.feature,
      row.model,
      amount,
      tokenCount(inputTokens),
      tokenCount(outputTokens),
    );
  }

  private expire(now: number): void {
    const stale = this.storage.sql
      .exec<ReservationRow>(
        "SELECT * FROM ai_reservations WHERE created_at <= ?",
        now - RESERVATION_TTL_MS,
      )
      .toArray();
    for (const row of stale) this.charge(row, row.estimate);
    const oldest = utcDay(now - RETENTION_DAYS * DAY_MS);
    this.storage.sql.exec("DELETE FROM ai_usage WHERE day < ?", oldest);
    this.storage.sql.exec("DELETE FROM ai_exhausted WHERE day < ?", oldest);
  }
}

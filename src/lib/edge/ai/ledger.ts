import { DurableObject } from "cloudflare:workers";

import type {
  AiUnit,
  AiUsageDay,
  AiUsageEntry,
  AiUsagePoint,
} from "@/lib/ai/config";
import type { Env } from "@/lib/edge/types";

const DAY_MS = 86_400_000;
/** A request that never reports back is charged its full estimate. */
export const RESERVATION_TTL_MS = 10 * 60_000;

export interface AiReservationInput {
  id: string;
  /** Each unit keeps its own account. */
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
  /** Part of the input that the provider read from its cache. */
  cachedTokens?: number;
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
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  requests: number;
};

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function tokenCount(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/**
 * One instance per deployment. Every AI request reserves its worst-case cost
 * here before it runs and settles the real cost afterwards, so concurrent
 * requests cannot pass the limits together. It stores totals only: never a
 * question, an answer or any analytics data.
 */
export class AiUsageLedger extends DurableObject<Env> {
  private readonly storage: DurableObjectStorage;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.storage = state.storage;
    const sql = state.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, unit TEXT NOT NULL,
      user_id TEXT NOT NULL, feature TEXT NOT NULL, model TEXT NOT NULL,
      estimate REAL NOT NULL, created_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS usage (
      day TEXT NOT NULL, unit TEXT NOT NULL, user_id TEXT NOT NULL,
      feature TEXT NOT NULL, model TEXT NOT NULL, amount REAL NOT NULL,
      input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (day, unit, user_id, feature, model)
    ) WITHOUT ROWID`);
    // Not a column of "usage": the version before this one writes that table by
    // position, and has to keep working when a deployment is rolled back.
    sql.exec(`CREATE TABLE IF NOT EXISTS cached_input (
      day TEXT NOT NULL, unit TEXT NOT NULL, user_id TEXT NOT NULL,
      feature TEXT NOT NULL, model TEXT NOT NULL, tokens INTEGER NOT NULL,
      PRIMARY KEY (day, unit, user_id, feature, model)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS exhausted (
      day TEXT NOT NULL, unit TEXT NOT NULL, PRIMARY KEY (day, unit)
    ) WITHOUT ROWID`);
  }

  async reserve(input: AiReservationInput): Promise<AiReservationResult> {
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
        "INSERT INTO reservations VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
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
  async settle(input: AiSettlement): Promise<void> {
    this.storage.transactionSync(() => {
      const [row] = this.storage.sql
        .exec<ReservationRow>(
          "SELECT * FROM reservations WHERE id = ?",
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
      this.charge(row, amount, input);
      if (input.providerExhausted)
        this.storage.sql.exec(
          "INSERT OR IGNORE INTO exhausted VALUES (?, ?)",
          row.day,
          row.unit,
        );
    });
  }

  async today(unit: AiUnit): Promise<AiUsageDay> {
    const now = Date.now();
    const day = utcDay(now);
    return this.storage.transactionSync(() => {
      this.expire(now);
      return {
        day,
        used: this.sum("usage", day, unit),
        reserved: this.sum("reservations", day, unit),
        providerExhausted: this.isExhausted(day, unit),
        entries: this.entriesSince(day, unit),
      };
    });
  }

  /** Settled totals of today and the days before it, oldest first. */
  async history(
    unit: AiUnit,
    days: number,
  ): Promise<{
    today: string;
    points: AiUsagePoint[];
    entries: AiUsageEntry[];
  }> {
    const now = Date.now();
    return this.storage.transactionSync(() => {
      this.expire(now);
      const first = utcDay(now - (days - 1) * DAY_MS);
      const points = this.storage.sql
        .exec<{ day: string; amount: number; requests: number }>(
          "SELECT day, SUM(amount) AS amount, SUM(requests) AS requests FROM usage WHERE day >= ? AND unit = ? GROUP BY day ORDER BY day",
          first,
          unit,
        )
        .toArray();
      return {
        today: utcDay(now),
        points,
        entries: this.entriesSince(first, unit),
      };
    });
  }

  /** Deletes days older than the retention and returns how many there were. */
  async prune(retentionDays: number): Promise<number> {
    const now = Date.now();
    const oldest = utcDay(now - retentionDays * DAY_MS);
    return this.storage.transactionSync(() => {
      this.expire(now);
      const [row] = this.storage.sql
        .exec<{ days: number }>(
          "SELECT COUNT(DISTINCT day) AS days FROM usage WHERE day <= ?",
          oldest,
        )
        .toArray();
      this.storage.sql.exec("DELETE FROM usage WHERE day <= ?", oldest);
      this.storage.sql.exec("DELETE FROM cached_input WHERE day <= ?", oldest);
      this.storage.sql.exec("DELETE FROM exhausted WHERE day <= ?", oldest);
      return Number(row?.days ?? 0);
    });
  }

  /** Who used what for which feature, largest first. */
  private entriesSince(day: string, unit: AiUnit): AiUsageEntry[] {
    return this.storage.sql
      .exec<UsageRow>(
        `SELECT user_id, feature, model, SUM(amount) AS amount,
           SUM(input_tokens) AS input_tokens,
           SUM(COALESCE(tokens, 0)) AS cached_tokens,
           SUM(output_tokens) AS output_tokens, SUM(requests) AS requests
         FROM usage LEFT JOIN cached_input
           USING (day, unit, user_id, feature, model)
         WHERE day >= ? AND unit = ?
         GROUP BY user_id, feature, model ORDER BY SUM(amount) DESC`,
        day,
        unit,
      )
      .toArray()
      .map((row) => ({
        userId: row.user_id,
        feature: row.feature,
        model: row.model,
        amount: row.amount,
        inputTokens: row.input_tokens,
        cachedTokens: row.cached_tokens,
        outputTokens: row.output_tokens,
        requests: row.requests,
      }));
  }

  private isExhausted(day: string, unit: string): boolean {
    return (
      this.storage.sql
        .exec(
          "SELECT unit FROM exhausted WHERE day = ? AND unit = ?",
          day,
          unit,
        )
        .toArray().length > 0
    );
  }

  private sum(
    table: "usage" | "reservations",
    day: string,
    unit: string,
    userId?: string,
  ): number {
    const column = table === "usage" ? "amount" : "estimate";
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
      this.sum("usage", day, unit, userId) +
      this.sum("reservations", day, unit, userId)
    );
  }

  private charge(
    row: ReservationRow,
    amount: number,
    tokens: Pick<
      AiSettlement,
      "inputTokens" | "cachedTokens" | "outputTokens"
    > = {},
  ): void {
    this.storage.sql.exec("DELETE FROM reservations WHERE id = ?", row.id);
    this.storage.sql.exec(
      `INSERT INTO usage (day, unit, user_id, feature, model, amount,
         input_tokens, output_tokens, requests)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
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
      tokenCount(tokens.inputTokens),
      tokenCount(tokens.outputTokens),
    );
    const cached = tokenCount(tokens.cachedTokens);
    if (cached > 0)
      this.storage.sql.exec(
        `INSERT INTO cached_input VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET tokens = tokens + excluded.tokens`,
        row.day,
        row.unit,
        row.user_id,
        row.feature,
        row.model,
        cached,
      );
  }

  private expire(now: number): void {
    const stale = this.storage.sql
      .exec<ReservationRow>(
        "SELECT * FROM reservations WHERE created_at <= ?",
        now - RESERVATION_TTL_MS,
      )
      .toArray();
    for (const row of stale) this.charge(row, row.estimate);
  }
}

import { PREPARE_TAGGED } from "@/lib/db/d1-runtime";
import type { Env } from "@/lib/edge/types";

/** Cloudflare Workers Free allows 50 subrequests per invocation; Paid allows 1,000. */
export const DEFAULT_SUBREQUEST_LIMIT = 50;
/** Reserved for buffered log flush, run-finish updates, claim release, and safety margin. */
export const DEFAULT_SUBREQUEST_RESERVE = 10;

export function isSubrequestLimitError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /too many subrequests/i.test(message);
}

export interface SubrequestBudget {
  readonly limit: number;
  readonly reserve: number;
  used(): number;
  remaining(): number;
  exhausted(): boolean;
  consume(count?: number): void;
}

const TRACKED_ENV_BUDGET = new WeakMap<object, SubrequestBudget>();
const RAW_D1_STATEMENT = new WeakMap<object, D1PreparedStatement>();

export function resolveSubrequestLimit(
  env?: Pick<Env, "TASK_SUBREQUEST_LIMIT">,
): number {
  const raw = env?.TASK_SUBREQUEST_LIMIT?.trim();
  if (!raw) return DEFAULT_SUBREQUEST_LIMIT;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= DEFAULT_SUBREQUEST_RESERVE) {
    return DEFAULT_SUBREQUEST_LIMIT;
  }
  return parsed;
}

export function createSubrequestBudget(
  limit = DEFAULT_SUBREQUEST_LIMIT,
  reserve = DEFAULT_SUBREQUEST_RESERVE,
): SubrequestBudget {
  const safeReserve =
    Number.isSafeInteger(reserve) && reserve >= 0
      ? reserve
      : DEFAULT_SUBREQUEST_RESERVE;
  const safeLimit =
    Number.isSafeInteger(limit) && limit > safeReserve
      ? limit
      : Math.max(DEFAULT_SUBREQUEST_LIMIT, safeReserve + 1);
  const activeLimit = safeLimit - safeReserve;
  let count = 0;

  return {
    limit: safeLimit,
    reserve: safeReserve,
    used: () => count,
    remaining: () => Math.max(0, activeLimit - count),
    exhausted: () => count >= activeLimit,
    consume(amount = 1) {
      if (Number.isFinite(amount) && amount > 0) count += amount;
    },
  };
}

function wrapD1Statement(
  statement: D1PreparedStatement,
  budget: SubrequestBudget,
): D1PreparedStatement {
  const proxy = new Proxy(statement, {
    get(target, property, receiver) {
      if (property === "bind") {
        return (...values: unknown[]) =>
          wrapD1Statement(target.bind(...values), budget);
      }
      if (
        property === "all" ||
        property === "run" ||
        property === "first" ||
        property === "raw"
      ) {
        return (...args: unknown[]) => {
          budget.consume(1);
          return (
            target[property] as (...values: unknown[]) => Promise<unknown>
          )(...args);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  RAW_D1_STATEMENT.set(proxy, statement);
  return proxy;
}

function unwrapD1Statement(
  statement: D1PreparedStatement,
): D1PreparedStatement {
  return RAW_D1_STATEMENT.get(statement) ?? statement;
}

function wrapD1Database<T extends D1Database | D1DatabaseSession>(
  database: T,
  budget: SubrequestBudget,
): T {
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (sql: string) => wrapD1Statement(target.prepare(sql), budget);
      }
      if (property === PREPARE_TAGGED) {
        const prepareTagged = (
          target as unknown as Record<
            symbol,
            ((sql: string, tag?: string) => D1PreparedStatement) | undefined
          >
        )[PREPARE_TAGGED];
        if (typeof prepareTagged === "function") {
          return (sql: string, tag?: string) =>
            wrapD1Statement(prepareTagged.call(target, sql, tag), budget);
        }
      }
      if (property === "batch") {
        return <R>(statements: D1PreparedStatement[]) => {
          budget.consume(1);
          return target.batch<R>(statements.map(unwrapD1Statement));
        };
      }
      if (property === "exec" && "exec" in target) {
        return (sql: string) => {
          budget.consume(1);
          return target.exec(sql);
        };
      }
      if (
        property === "withSession" &&
        "withSession" in target &&
        typeof target.withSession === "function"
      ) {
        return (constraint?: D1SessionConstraint) =>
          wrapD1Database(target.withSession(constraint), budget);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Wraps `env.DB` so every D1 API call (`all`, `first`, `run`, `raw`, `batch`,
 * `exec`) decrements the shared per-invocation subrequest budget.
 */
export function withSubrequestBudget<T extends Pick<Env, "DB">>(
  env: T,
  budget: SubrequestBudget,
): T {
  if (TRACKED_ENV_BUDGET.get(env) === budget) return env;
  let rawDb: D1Database | undefined;
  let wrappedDb: D1Database | undefined;
  const proxy = new Proxy(env, {
    get(target, property, receiver) {
      if (property === "DB") {
        const database = target.DB;
        if (!wrappedDb || rawDb !== database) {
          wrappedDb = wrapD1Database(database, budget);
          rawDb = database;
        }
        return wrappedDb;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  TRACKED_ENV_BUDGET.set(proxy, budget);
  return proxy;
}

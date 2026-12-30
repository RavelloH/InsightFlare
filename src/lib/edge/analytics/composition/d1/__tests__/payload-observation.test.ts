import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { payloadObservationMiddleware } from "@/lib/edge/analytics/composition/d1/payload-observation";
import { resetPayloadObservationThrottle } from "@/lib/edge/events/payload-index-observation";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

const dbs: DatabaseSync[] = [];
beforeEach(() => resetPayloadObservationThrottle());
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const payload = (path: string, operator: string, value: unknown) => ({
  kind: "condition",
  target: { kind: "event-payload", path },
  operator,
  value,
});
const name = (value: string) => ({
  kind: "condition",
  target: { kind: "field", field: "event.name" },
  operator: "eq",
  value,
});

function setup() {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one');
    INSERT INTO event_names(id, site_pk, name) VALUES (10, 1, 'checkout'), (11, 1, '@purchase');
  `);
  const env = { DB: createSqliteD1Database(db) } as unknown as Env;
  return { db, middleware: payloadObservationMiddleware(env, "one") };
}

async function run(
  middleware: ReturnType<typeof payloadObservationMiddleware>,
  input: unknown,
) {
  const logger = createInvocationLogger({
    source: "worker",
    trigger: "request",
  });
  const result = await runWithInvocationLogger(logger, () =>
    middleware("event-summary" as never, input, async (value) => value),
  );
  await logger.emitWhenComplete();
  return result;
}

const rows = (db: DatabaseSync) =>
  db
    .prepare(
      "SELECT event_name_id AS id, path, value_type AS type, status, observed_requests AS n FROM event_payload_indexes ORDER BY event_name_id",
    )
    .all();

describe("payload index observation middleware", () => {
  it("records shapes scoped by the addressed event or event.name filters", async () => {
    const { db, middleware } = setup();
    const filters = {
      version: 1,
      root: {
        kind: "and",
        children: [payload("/plan", "eq", "pro"), name("checkout")],
      },
    };
    const input = { filters };
    expect(await run(middleware, input)).toBe(input);
    await run(middleware, {
      filters: { version: 1, root: payload("/amount", "gt", 5) },
      eventKey: "system:@purchase",
    });
    expect(rows(db)).toEqual([
      { id: -1, path: "/amount", type: 2, status: "candidate", n: 1 },
      { id: 10, path: "/plan", type: 1, status: "candidate", n: 1 },
    ]);
  });

  it("ignores unscoped, non-payload and unknown-site queries and never fails the query", async () => {
    const { db, middleware } = setup();
    await run(middleware, {
      filters: { version: 1, root: payload("/plan", "eq", "pro") },
    });
    await run(middleware, { filters: { version: 1, root: name("checkout") } });
    await run(middleware, {
      filters: { version: 1, root: payload("/plan", "eq", "pro") },
      eventName: "missing",
    });
    expect(rows(db)).toEqual([]);
    const broken = payloadObservationMiddleware(
      { DB: null } as unknown as Env,
      "one",
    );
    const input = {
      filters: { version: 1, root: payload("/plan", "eq", "pro") },
      eventName: "checkout",
    };
    expect(await run(broken, input)).toBe(input);
    // Outside an invocation there is no lifetime to extend: skip silently.
    expect(
      await middleware("event-summary" as never, input, async (v) => v),
    ).toBe(input);
    expect(rows(db)).toEqual([]);
  });
});

import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { handleSmartIndexAdmin } from "@/lib/edge/admin/analytics-engine/smart-index";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  changeSmartIndexPolicy,
  expireSmartIndexCandidates,
  readSmartIndexDiagnostics,
  sampleSmartIndexCandidate,
} from "@/lib/edge/events/smart-index-diagnostics";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/edge/admin/auth", () => ({ requireActor: vi.fn() }));

const now = 20_100 * 86_400_000;
const firstObservedAt = now - 2 * 86_400_000;
const version = { id: 1, revision: 0, firstObservedAt };
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  vi.resetAllMocks();
});

function setup() {
  const sqlite = createMigratedDatabase();
  databases.push(sqlite);
  const env = { DB: createSqliteD1Database(sqlite) } as Env;
  sqlite.exec(`
    INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'one'), (2, 'two');
    INSERT INTO event_names (id, site_pk, name) VALUES (11, 1, 'checkout'), (12, 2, 'checkout');
  `);
  const bucket = {
    requests: 7,
    statements: 7,
    rowsRead: 3000,
    costedStatements: 7,
    managedRequests: 7,
  };
  sqlite
    .prepare(
      `INSERT INTO event_payload_indexes (
      id, site_pk, event_name_id, path, value_type, first_observed_at, last_observed_at, observation_buckets_json
    ) VALUES (1, 1, 11, '/plan', 1, ?, ?, ?)`,
    )
    .run(
      firstObservedAt,
      now - 1000,
      JSON.stringify({
        20_099: bucket,
        20_098: bucket,
        20_080: bucket,
        20_101: bucket,
      }),
    );
  const event = sqlite.prepare(`INSERT INTO events(
      site_pk, event_name_id, event_id, occurred_at, received_at, source, properties_json, node_count, payload_bytes
    ) VALUES (?, ?, ?, ?, ?, 'server', ?, 2, ?)`);
  function add(id: string, data: string, site = 1, bytes = data.length) {
    event.run(site, site === 1 ? 11 : 12, id, now - 5, now - 5, data, bytes);
  }
  add("a", '{"plan":"a"}');
  add("b", '{"plan":"a"}');
  add("c", '{"plan":"b"}');
  add("d", '{"plan":1}');
  add("e", '{"other":"a"}');
  add("f", '{"plan":"skip"}', 1, 10_000);
  add("other-site", '{"plan":"other site"}', 2);
  return { sqlite, env, db: createDatabaseRuntime(env.DB) };
}

describe("Smart Index diagnostics on migrated SQLite", () => {
  it("displays recent demand and observed rows with actual coverage", async () => {
    const { db } = setup();
    const diagnostic = await readSmartIndexDiagnostics(db, 0, now);
    expect(diagnostic).toMatchObject({
      enabled: false,
      summary: { candidates: 1, effective: 0, built: 0 },
      nextCursor: null,
      candidates: [
        {
          id: 1,
          siteId: "one",
          eventName: "checkout",
          path: "/plan",
          recommendation: "measure",
          recent: {
            requests: 14,
            statements: 14,
            costedStatements: 14,
            rowsRead: 6000,
            activeDays: 2,
          },
        },
      ],
    });
    expect((await readSmartIndexDiagnostics(db, 1, now)).candidates).toEqual(
      [],
    );
  });

  it("filters by status and sums daily statements over all candidates", async () => {
    const { db } = setup();
    const all = await readSmartIndexDiagnostics(db, 0, now);
    const [candidate] = all.candidates;
    expect(all.activity).toHaveLength(14);
    expect(all.activity).toEqual(candidate!.daily);
    expect(all.activity.reduce((total, day) => total + day.statements, 0)).toBe(
      candidate!.recent.statements,
    );
    const only = async (status: (typeof candidate)["status"]) =>
      (await readSmartIndexDiagnostics(db, 0, now, status)).candidates.length;
    expect(await only(candidate!.status)).toBe(1);
    expect(await only("deprecated")).toBe(0);
  });

  it("samples only its own site, bounds payload work and provides aggregate distributions", async () => {
    const { db } = setup();
    expect(await sampleSmartIndexCandidate(db, version, now)).toEqual({
      sampledAt: now,
      sampledEvents: 6,
      sampledTypedValues: 3,
      distinctValues: 2,
      largestValueGroup: 2,
      rowsRead: null,
    });
    // Sampling writes nothing, so the version and re-check clock stay put.
    expect(
      await sampleSmartIndexCandidate(db, version, now + 1000),
    ).toMatchObject({ sampledEvents: 6 });
    expect(
      (await readSmartIndexDiagnostics(db, 0, now)).candidates,
    ).toMatchObject([{ revision: 0, lastEvaluatedAt: null }]);
    expect(await changeSmartIndexPolicy(db, version, "disabled", now)).toBe(
      true,
    );
    expect(
      await sampleSmartIndexCandidate(db, { ...version, revision: 1 }, now),
    ).toBeNull();
  });

  it("releases stale recommendation slots while retaining pinned or owned rows", async () => {
    const { sqlite, db } = setup();
    const oldest = now - 50 * 86_400_000;
    for (const [path, policy, physical, indexName] of [
      ["/old", "auto", "absent", null],
      ["/pinned", "pinned", "absent", null],
      ["/owned", "auto", "error", "owned"],
    ]) {
      sqlite
        .prepare(
          `INSERT INTO event_payload_indexes(site_pk, event_name_id, path, value_type,
        policy, physical_status, physical_index_name, last_observed_at)
        VALUES (1, 11, ?, 1, ?, ?, ?, ?)`,
        )
        .run(path, policy, physical, indexName, oldest);
    }
    expect(await expireSmartIndexCandidates(db, now)).toBe(1);
    expect(
      sqlite
        .prepare("SELECT path FROM event_payload_indexes ORDER BY id")
        .all(),
    ).toEqual(["/plan", "/pinned", "/owned"].map((path) => ({ path })));
  });
});

describe("Smart Index admin authorization and input", () => {
  it("checks the system admin role before returning candidate fields", async () => {
    const { env } = setup();
    const url = new URL("https://app.test/api/private/admin/smart-index");
    vi.mocked(requireActor).mockResolvedValueOnce(
      new Response(null, { status: 401 }),
    );
    expect(
      (await handleSmartIndexAdmin(new Request(url), env, url)).status,
    ).toBe(401);
    vi.mocked(requireActor).mockResolvedValueOnce({ isAdmin: false } as never);
    expect(
      (await handleSmartIndexAdmin(new Request(url), env, url)).status,
    ).toBe(403);
    vi.mocked(requireActor).mockResolvedValue({ isAdmin: true } as never);
    const response = await handleSmartIndexAdmin(new Request(url), env, url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      data: { candidates: [{ path: "/plan" }] },
    });
  });

  it("switches Smart Index on and off", async () => {
    const { env } = setup();
    const url = new URL("https://app.test/api/private/admin/smart-index");
    vi.mocked(requireActor).mockResolvedValue({ isAdmin: true } as never);
    const read = async () => {
      const response = await handleSmartIndexAdmin(new Request(url), env, url);
      return ((await response.json()) as { data: { enabled: boolean } }).data
        .enabled;
    };
    for (const enabled of [true, false]) {
      const request = new Request(url, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      expect((await handleSmartIndexAdmin(request, env, url)).status).toBe(200);
      expect(await read()).toBe(enabled);
    }
  });

  it("accepts a versioned candidate and rejects an injected path and stale updates", async () => {
    const { env } = setup();
    const url = new URL("https://app.test/api/private/admin/smart-index");
    vi.mocked(requireActor).mockResolvedValue({ isAdmin: true } as never);
    const response = (fields: object) =>
      handleSmartIndexAdmin(
        new Request(url, { method: "PATCH", body: JSON.stringify(fields) }),
        env,
        url,
      );
    expect(
      (await response({ ...version, policy: "pinned", path: "/extra" })).status,
    ).toBe(400);
    expect((await response({ ...version, policy: "pinned" })).status).toBe(200);
    expect((await response({ ...version, policy: "disabled" })).status).toBe(
      409,
    );
  });
});

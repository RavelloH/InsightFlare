// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

it("requires an explicit relation scope without breaking filter conversion", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`
      INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
      INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','site.example.org');
    `);
    const call = toolsFor(
      { DB: createSqliteD1Database(db) } as Env,
      {
        kind: "oauth",
        teamId: "t",
        siteIds: ["s"],
        userId: "u",
        grantId: "g",
        scopes: ["analytics:read"],
      },
      new AbortController().signal,
    );
    const subject = { type: "site", id: "s" };
    const filter = {
      type: "dsl",
      expression:
        'sequence([EVENT { $.name eq "failure" }, EVENT { $.name eq "success" }]) exists',
    };
    for (const action of ["validate", "explain"]) {
      await expect(
        call("process_filter", { action, subject, filter }),
      ).resolves.toMatchObject({
        valid: false,
        status: "scope_required",
        requestedScope: "auto",
        allowedScopes: ["session", "visitor"],
        executed: false,
      });
    }
    const converted = await call("process_filter", {
      action: "convert",
      subject,
      filter,
      scope: "session",
    });
    expect(converted).toMatchObject({
      scope: "session",
      dsl: expect.any(String),
    });
    const { dsl } = converted as { dsl: string };
    await expect(
      call("process_filter", {
        action: "validate",
        subject,
        filter: { type: "dsl", expression: dsl },
        scope: "session",
      }),
    ).resolves.toMatchObject({
      valid: true,
      scope: "session",
      executed: false,
    });
    await expect(
      call("process_filter", {
        action: "validate",
        subject,
        filter,
        scope: "event",
      }),
    ).rejects.toThrow(/session scope/);
    await expect(
      call("search_records", {
        type: "visitor",
        subject,
        timeRange: { kind: "preset", preset: "last_7_days" },
        funnelStage: { funnelId: "f", stepId: "step", outcome: "reached" },
      }),
    ).rejects.toThrow("denied");
    const query = {
      type: "overview",
      mode: "validate",
      subject,
      filter,
      timeRange: { kind: "preset", preset: "last_7_days" },
    };
    await expect(call("query", query)).rejects.toThrow(/session scope/);
    await expect(
      call("query", { ...query, scope: "session" }),
    ).resolves.toMatchObject({ scope: "session", executed: false });
    const now = Date.parse("2026-01-02T00:00:00Z");
    const funnel = {
      filterDslVersion: 1,
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { id: "first", filterDsl: 'event.name eq "failure"' },
        { id: "second", filterDsl: 'event.name eq "success"' },
      ],
    };
    db.prepare(
      "INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version) VALUES ('f','s','funnel','Example',?,2)",
    ).run(JSON.stringify(funnel));
    db.exec("INSERT OR IGNORE INTO site_identities(site_id) VALUES ('s')");
    const identity = db
      .prepare("SELECT site_pk FROM site_identities WHERE site_id='s'")
      .get()?.site_pk;
    if (typeof identity !== "number") throw Error("fixture site missing");
    db.prepare(
      "INSERT INTO event_names(id,site_pk,name) VALUES (1,?,'failure'),(2,?,'success')",
    ).run(identity, identity);
    const insert = db.prepare(
      "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,session_id,visitor_id,node_count,payload_bytes) VALUES (?,?,?,?,?,'browser',?,?,1,2)",
    );
    const recent = now - 600_000;
    for (const [key, name, session, offset] of [
      ["a1", 1, "reached", 1],
      ["a2", 2, "reached", 2],
      ["b1", 2, "backwards", 1],
      ["b2", 1, "backwards", 2],
      ["c1", 2, "no-first", 1],
    ] as const)
      insert.run(
        identity,
        key,
        name,
        recent + offset,
        recent + offset,
        session,
        session,
      );
    const authorized = toolsFor(
      {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "local-test-secret",
      } as Env,
      {
        kind: "oauth",
        teamId: "t",
        siteIds: ["s"],
        userId: "u",
        grantId: "g",
        scopes: [
          "analytics:read",
          "analysis:read",
          "analytics_detail:read",
          "journey:read",
        ],
      },
      new AbortController().signal,
      now,
    );
    const args = {
      type: "session",
      subject,
      timeRange: {
        kind: "absolute",
        from: "2026-01-01T00:00:00Z",
        to: "2026-01-02T00:00:00Z",
      },
    };
    for (const [outcome, sessionId] of [
      ["reached", "reached"],
      ["unconverted_in_range", "backwards"],
    ]) {
      const list = await authorized("search_records", {
        ...args,
        funnelStage: { funnelId: "f", stepId: "second", outcome },
      });
      expect(list).toMatchObject({ data: [{ sessionId }] });
    }
  } finally {
    db.close();
  }
});

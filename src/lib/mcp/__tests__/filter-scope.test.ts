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
  } finally {
    db.close();
  }
});

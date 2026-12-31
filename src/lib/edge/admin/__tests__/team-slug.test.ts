import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { uniqueTeamSlug } from "@/lib/edge/admin/access";
import type { Env } from "@/lib/edge/types";

const close: Array<() => void> = [];
afterEach(() => {
  while (close.length) close.pop()?.();
});

function env() {
  const database = createMigratedDatabase();
  close.push(() => database.close());
  database
    .prepare("INSERT INTO users (id,email,username) VALUES (?,?,?)")
    .run("u", "u@example.test", "u");
  database
    .prepare("INSERT INTO teams (id,name,slug,owner_user_id) VALUES (?,?,?,?)")
    .run("t", "Taken", "dashboards-2", "u");
  return { DB: createSqliteD1Database(database) } as unknown as Env;
}

describe("uniqueTeamSlug", () => {
  it("never returns a slug that collides with a static app route", async () => {
    const db = env();
    expect(await uniqueTeamSlug(db, "Integrations")).toBe("integrations-2");
    expect(await uniqueTeamSlug(db, "Inbox")).toBe("inbox-2");
    expect(await uniqueTeamSlug(db, "Conversations")).toBe("conversations-2");
    expect(await uniqueTeamSlug(db, "Dashboards")).toBe("dashboards-3");
    expect(await uniqueTeamSlug(db, "Marketing")).toBe("marketing");
  });
});

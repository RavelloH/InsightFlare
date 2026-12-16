// @vitest-environment node
import { describe, expect, it } from "vitest";

import { buildGoalSeed } from "./e2e/seed-goal";
import { createMigratedDatabase } from "./schema/database";

describe("goal E2E seed", () => {
  it("writes two visit-linked events to the current migrated event schema", () => {
    const db = createMigratedDatabase();
    try {
      const fixture = buildGoalSeed({
        eventName: "test-goal",
        nowMs: 1_800_000_000_000,
        runId: "run-1",
        siteId: "site-1",
      });
      for (const statement of fixture.trim().split("\n")) {
        expect(statement).toMatch(/;$/);
        db.exec(statement);
      }
      expect(db.prepare("SELECT COUNT(*) AS total FROM visits").get()).toEqual({
        total: 3,
      });
      expect(
        db
          .prepare(
            "SELECT e.visit_id AS visitId, n.name, json_extract(e.properties_json, '$.plan') AS plan FROM events e JOIN event_names n ON n.id=e.event_name_id JOIN visits v ON v.site_pk=e.site_pk AND v.visit_id=e.visit_id ORDER BY e.occurred_at",
          )
          .all(),
      ).toEqual([
        { visitId: "run-1-goal-visit-a", name: "test-goal", plan: "pro" },
        { visitId: "run-1-goal-visit-b", name: "test-goal", plan: "pro" },
      ]);
    } finally {
      db.close();
    }
  });
});

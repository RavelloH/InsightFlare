// @vitest-environment node
import { expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { readFormFieldReport } from "@/lib/edge/analytics/providers/d1/internal/form-field-report";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";
it("uses exact system facts, fixed focus bins, and separate missing/declared validity", async () => {
  const db = createMigratedDatabase();
  try {
    db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES(7,'site'),(8,'other-site'); INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-124,NULL,'#form_field'); INSERT INTO event_names(id,site_pk,name) VALUES(42,7,'#form_field')",
    );
    expect(
      db
        .prepare(
          "SELECT name FROM event_names WHERE id=-124 AND site_pk IS NULL",
        )
        .get(),
    ).toEqual({ name: "#form_field" });
    const add = (
      eventId: string,
      props: object,
      pk = 7,
      eventNameId = -124,
      occurredAt = 2500,
    ) =>
      insertFixtureEvent(db, {
        eventId,
        eventNameId,
        sitePk: pk,
        occurredAt,
        properties: { formKey: "preferences", fieldKey: "topic", ...props },
      });
    add("zero", {
      focusDurationMs: 0,
      interactionCount: 1,
      changed: false,
      valid: false,
    });
    add("one", {
      focusDurationMs: 1000,
      interactionCount: 2,
      changed: true,
      valid: true,
    });
    add("five", { focusDurationMs: 5000, interactionCount: 3, changed: true });
    add("thirty", {
      focusDurationMs: 30000,
      interactionCount: 4,
      changed: false,
      fieldKey: "other",
    });
    add("unknown", {
      focusDurationMs: false,
      interactionCount: true,
      changed: "unknown",
      valid: 0,
      fieldKey: "other",
    });
    add("ordinary", { changed: true, valid: false }, 7, 42);
    add("outside", { changed: true, valid: false }, 7, -124, 7500);
    add("other-site", { changed: true, valid: false }, 8);
    const env = { DB: createSqliteD1Database(db) } as unknown as Env;
    const window = {
      startMs: 1000,
      endExclusiveMs: 7500,
      nowMs: 7500,
      timeZone: "UTC",
    };
    expect(
      await readFormFieldReport(env, "site", window, EMPTY_FILTER_DOCUMENT),
    ).toEqual({
      observed: 5,
      interacted: 2.5,
      changed: 2,
      unchanged: 2,
      unknownChanged: 1,
      passed: 1,
      failed: 1,
      unknownValidity: 3,
      focusBuckets: [1, 1, 1, 1, 1],
      fields: [
        {
          formKey: "preferences",
          fieldKey: "topic",
          observed: 3,
          avgInteractions: 2,
        },
        {
          formKey: "preferences",
          fieldKey: "other",
          observed: 2,
          avgInteractions: 4,
        },
      ],
    });
    const f = parseFilterDsl(
      'event.payload("/fieldKey") eq "topic"',
      analyticsFilterRegistry,
    );
    expect(await readFormFieldReport(env, "site", window, f)).toMatchObject({
      observed: 3,
      focusBuckets: [1, 1, 1, 0, 0],
    });
    expect(
      await readFormFieldReport(
        env,
        "missing-site",
        window,
        EMPTY_FILTER_DOCUMENT,
      ),
    ).toMatchObject({
      observed: 0,
      interacted: null,
      focusBuckets: [0, 0, 0, 0, 0],
    });
  } finally {
    db.close();
  }
});

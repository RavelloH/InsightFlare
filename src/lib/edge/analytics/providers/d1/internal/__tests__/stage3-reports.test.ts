// @vitest-environment node
import { expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { queryEventFieldValuesPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";
it("keeps confirmed/declared observations, unknown measurements, private boundaries and stable identities separate", async () => {
  const db = createMigratedDatabase();
  try {
    db.exec(`INSERT INTO site_identities(site_pk,site_id) VALUES(7,'my-site'),(8,'other-site');
 INSERT INTO event_names(id,site_pk,name) VALUES(42,7,'#print'),(43,7,'#network_change');`);
    expect(
      db
        .prepare(
          "SELECT id,name FROM event_names WHERE id IN (-116,-117,-118,-125,-126,-127) AND site_pk IS NULL ORDER BY id DESC",
        )
        .all(),
    ).toEqual([
      { id: -116, name: "#pwa_install_prompt" },
      { id: -117, name: "#pwa_install" },
      { id: -118, name: "#pwa_launch" },
      { id: -125, name: "#print" },
      { id: -126, name: "#network_change" },
      { id: -127, name: "#file_select" },
    ]);
    const add = (
      eventId: string,
      id: number,
      properties: object,
      sitePk = 7,
      occurredAt = 2500,
    ) =>
      insertFixtureEvent(db, {
        eventId,
        eventNameId: id,
        properties,
        sitePk,
        occurredAt,
      });
    add("shown", -116, { outcome: "shown", source: "app" });
    add("choice", -116, { outcome: "accepted", source: "app" });
    add("install", -117, { source: "browser_event" });
    add("app", -117, { source: "app_confirmed" });
    add("launch", -118, {
      displayMode: "standalone",
      detection: "media_query",
    });
    add("opened", -125, {
      action: "dialog_opened",
      method: "app",
      contentKey: "invoice",
    });
    add("closed", -125, { action: "dialog_closed", method: "browser_event" });
    add("legacy", 42, { action: "dialog_opened", contentKey: "legacy" });
    add("lost", -126, { state: "offline", previous: "online" });
    add("back", -126, {
      state: "online",
      previous: "offline",
      offlineDurationMs: 0,
      effectiveType: "4g",
      saveData: false,
    });
    add("unknown-duration", -126, { state: "online", previous: "offline" });
    add("historical", 43, { state: "online", offlineDurationMs: 55 });
    add("other-site", -126, { state: "online", offlineDurationMs: 56 }, 8);
    add(
      "other-time",
      -126,
      { state: "online", offlineDurationMs: 57 },
      7,
      7500,
    );
    add("file", -127, {
      count: 1,
      category: "document",
      sizeBucket: "1mb_10mb",
      inputKey: "resume",
    });
    add("capped", -127, {
      count: 100,
      countCapped: true,
      category: "mixed",
      inputKey: "attachments",
    });
    const env = {
      DB: createSqliteD1Database(db),
      DAILY_SALT_SECRET: "test",
    } as unknown as Env;
    const window = {
      startMs: 1000,
      endExclusiveMs: 7500,
      nowMs: 7500,
      timeZone: "UTC",
    };
    const field = async (
      name: string,
      path: string,
      type: "string" | "number" | "boolean" = "string",
      filters = EMPTY_FILTER_DOCUMENT,
    ) =>
      (
        await queryEventFieldValuesPageFromD1(
          env,
          "my-site",
          window,
          filters,
          { system: true, name },
          path,
          type,
          10,
        )
      ).items;
    const str = async (...args: Parameters<typeof field>) =>
      (await field(...args)).map((r) => [r.stringValue, r.events]);
    expect(await str("#pwa_install_prompt", "/outcome")).toEqual([
      ["accepted", 1],
      ["shown", 1],
    ]);
    expect(await str("#pwa_install", "/source")).toEqual([
      ["app_confirmed", 1],
      ["browser_event", 1],
    ]);
    expect(await str("#pwa_launch", "/displayMode")).toEqual([
      ["standalone", 1],
    ]);
    expect(await str("#print", "/action")).toEqual([
      ["dialog_closed", 1],
      ["dialog_opened", 1],
    ]);
    expect(await str("#print", "/contentKey")).toEqual([["invoice", 1]]);
    expect(await str("#network_change", "/state")).toEqual([
      ["online", 2],
      ["offline", 1],
    ]);
    expect(
      (await field("#network_change", "/offlineDurationMs", "number")).map(
        (r) => [r.numberValue, r.events],
      ),
    ).toEqual([[0, 1]]);
    expect(
      (await field("#network_change", "/saveData", "boolean")).map((r) => [
        r.booleanValue,
        r.events,
      ]),
    ).toEqual([[0, 1]]);
    expect(
      (await field("#file_select", "/count", "number")).map((r) => [
        r.numberValue,
        r.events,
      ]),
    ).toEqual([
      [1, 1],
      [100, 1],
    ]);
    const filtered = parseFilterDsl(
      'event.payload("/category") eq "mixed"',
      analyticsFilterRegistry,
    );
    expect(
      await str("#file_select", "/sizeBucket", "string", filtered),
    ).toEqual([]);
  } finally {
    db.close();
  }
});

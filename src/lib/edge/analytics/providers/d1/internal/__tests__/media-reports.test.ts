// @vitest-environment node
import { expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { queryEventFieldValuesPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";
it("keeps exact media events, stable providers, report-period/site bounds, and observed vs unknown timing separate", async () => {
  const db = createMigratedDatabase();
  try {
    db.exec(`INSERT INTO site_identities(site_pk,site_id) VALUES(7,'my-site'),(8,'other-site');
 INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-110,NULL,'#media_start'),(-111,NULL,'#media_pause'),(-112,NULL,'#media_progress'),(-113,NULL,'#media_end'),(-114,NULL,'#media_error');
 INSERT INTO event_names(id,site_pk,name) VALUES(42,7,'#media_start');`);
    expect(
      db
        .prepare(
          "SELECT name FROM event_names WHERE id=-110 AND site_pk IS NULL",
        )
        .get(),
    ).toEqual({ name: "#media_start" });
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
    const html = { provider: "html5", mediaType: "audio", mediaKey: "demo" };
    const youtube = {
      provider: "youtube",
      mediaType: "video",
      mediaKey: "tutorial",
    };
    add("s1", -110, html);
    add("s2", -110, youtube);
    add("s3", -110, youtube);
    add("s4", -110, youtube, 8);
    add("s5", -110, html, 7, 7500);
    add("historical", 42, { provider: "historical", mediaKey: "same_naming" });
    add("p", -111, html);
    add("f1", -112, {
      ...youtube,
      milestone: 100,
      durationMs: 800,
      positionMs: 800,
    });
    add("f2", -112, {
      ...html,
      milestone: 25,
      durationMs: 800,
      positionMs: 200,
    });
    add("e1", -113, { ...html, playedMs: 0 });
    add("e2", -113, youtube);
    add("e3", -113, { ...youtube, playedMs: 900 });
    add("err", -114, { ...html, errorCode: "network" });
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
    const all = EMPTY_FILTER_DOCUMENT;
    const field = async (
      name: string,
      path: string,
      type: string,
      filters = all,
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
    const count = async (name: string) =>
      (
        await queryEventTypeOverviewFromD1(
          env,
          "my-site",
          window,
          all,
          { system: true, name },
          { includeBreakdowns: false },
        )
      ).summary.events;
    await expect(
      Promise.all(
        [
          "#media_start",
          "#media_pause",
          "#media_progress",
          "#media_end",
          "#media_error",
        ].map(count),
      ),
    ).resolves.toEqual([3, 1, 2, 3, 1]);
    expect(
      (await field("#media_start", "/provider", "string")).map((x) => [
        x.stringValue,
        x.events,
      ]),
    ).toEqual([
      ["youtube", 2],
      ["html5", 1],
    ]);
    expect(
      (await field("#media_progress", "/milestone", "number"))
        .map((x) => x.numberValue)
        .sort((a, b) => Number(a) - Number(b)),
    ).toEqual([25, 100]);
    expect(
      (await field("#media_end", "/playedMs", "number")).map((x) => [
        x.numberValue,
        x.events,
      ]),
    ).toEqual([
      [0, 1],
      [900, 1],
    ]);
    const onlyYT = parseFilterDsl(
      'event.payload("/provider") eq "youtube"',
      analyticsFilterRegistry,
    );
    expect(
      (await field("#media_start", "/mediaKey", "string", onlyYT)).map((x) => [
        x.stringValue,
        x.events,
      ]),
    ).toEqual([["tutorial", 2]]);
    expect(await field("#media_error", "/errorCode", "string", onlyYT)).toEqual(
      [],
    );
  } finally {
    db.close();
  }
});

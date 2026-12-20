// @vitest-environment node
import { expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import {
  SUPPLEMENTAL_EVENT_REPORTS,
  type SupplementalReportKind,
  supplementalReportKind,
} from "@/lib/edge/analytics/contract/supplemental-event-report";
import { readSupplementalEventReport } from "@/lib/edge/analytics/providers/d1/internal/supplemental-report";
import type { Env } from "@/lib/edge/types";
import { resolveEventName } from "@/lib/events/registry";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

it("restricts routing to three typed system keys", () => {
  expect(supplementalReportKind("system:#engagement")).toBe("engagement");
  expect(supplementalReportKind("system:#anchor_navigation")).toBe(
    "anchorNavigation",
  );
  expect(supplementalReportKind("system:#ui_interaction")).toBe(
    "uiInteraction",
  );
  for (const key of [
    "custom:#engagement",
    "#engagement",
    "system:#outbound_click",
    "system:#engagement.extra",
  ])
    expect(supplementalReportKind(key)).toBeUndefined();
});
it("aggregates exact IDs, time windows, filters and sources without reading URL or unlisted detail", async () => {
  const db = createMigratedDatabase();
  try {
    db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES(7,'chosen'),(8,'other')",
    );
    for (const { id, name } of Object.values(SUPPLEMENTAL_EVENT_REPORTS)) {
      expect(resolveEventName(name, "browser")).toMatchObject({
        ok: true,
        systemId: id,
      });
      expect(
        db.prepare("SELECT name,site_pk FROM event_names WHERE id=?").get(id),
      ).toEqual({ name, site_pk: null });
    }
    db.exec(
      "INSERT INTO event_names (id,site_pk,name) VALUES(55,7,'#engagement'),(56,7,'#anchor_navigation'),(57,7,'#ui_interaction')",
    );
    const add = (
      eventId: string,
      eventNameId: number,
      properties: object,
      extra: Partial<Parameters<typeof insertFixtureEvent>[1]> = {},
    ) =>
      insertFixtureEvent(db, {
        eventId,
        eventNameId,
        properties,
        sitePk: 7,
        occurredAt: 2000,
        ...extra,
      });
    add("first", -130, {
      activeMs: 500,
      visibleMs: 1000,
      method: "activity_timeout",
      endReason: "hidden",
      raw: "private",
    });
    add("second", -130, {
      activeMs: 200,
      visibleMs: 3000,
      method: "activity_timeout",
      endReason: "leave",
    });
    add("bad-cohort", -130, {
      activeMs: 1100,
      visibleMs: 3,
      method: "activity_timeout",
      endReason: "manual",
    });
    add(
      "ignored-source",
      -130,
      {
        activeMs: 1000,
        visibleMs: 1250,
        method: "activity_timeout",
        endReason: "route",
      },
      { source: "server" },
    );
    add("ordinary", 55, {
      activeMs: 9000,
      visibleMs: 10000,
      method: "activity_timeout",
      endReason: "manual",
    });
    add(
      "outside",
      -130,
      {
        activeMs: 700,
        visibleMs: 1000,
        method: "activity_timeout",
        endReason: "route",
      },
      { occurredAt: 5000 },
    );
    add("a", -128, {
      anchorKey: "pricing",
      method: "keyboard",
      action: "navigate",
      hash: "#raw-secret",
    });
    add("b", -128, { anchorKey: "pricing", method: "app", action: "navigate" });
    add("c", -128, {
      anchorKey: "constructor",
      method: "unknown",
      action: "private",
    });
    add(
      "other-site",
      -128,
      { anchorKey: "other_site", method: "link" },
      { sitePk: 8 },
    );
    add("old-anchor", 56, { anchorKey: "legacy", method: "link" });
    add("ui", -129, {
      componentKey: "faq",
      componentType: "accordion",
      action: "expand",
      optionKey: "billing",
      method: "app",
    });
    add("unsafe", -129, {
      componentKey: "unsafe#key",
      componentType: "private",
      action: "unknown",
      optionKey: "private@example.com",
      method: "app",
    });
    add("old-ui", 57, {
      componentKey: "old",
      componentType: "dialog",
      action: "open",
    });
    const env = {
      DB: createSqliteD1Database(db),
      DAILY_SALT_SECRET: "test",
    } as unknown as Env;
    const window = {
      startMs: 1000,
      endExclusiveMs: 5000,
      nowMs: 5000,
      timeZone: "UTC",
    };
    const read = (
      kind: SupplementalReportKind,
      filter = EMPTY_FILTER_DOCUMENT,
      siteId = "chosen",
    ) => readSupplementalEventReport(env, siteId, window, filter, kind);
    expect(await read("engagement")).toEqual({
      kind: "engagement",
      segments: 3,
      validSegments: 2,
      activeMs: 700,
      visibleMs: 4000,
      activeRatio: 0.175,
      endReasons: [
        { value: "hidden", events: 1 },
        { value: "leave", events: 1 },
      ],
    });
    expect(
      await read("engagement", EMPTY_FILTER_DOCUMENT, "other"),
    ).toMatchObject({
      segments: 0,
      validSegments: 0,
      activeMs: null,
      visibleMs: null,
      activeRatio: null,
    });
    const filters = parseFilterDsl(
      'event.payload("/endReason") eq "hidden"',
      analyticsFilterRegistry,
    );
    expect(await read("engagement", filters)).toMatchObject({
      segments: 1,
      activeMs: 500,
      visibleMs: 1000,
      activeRatio: 0.5,
    });
    const anchor = await read("anchorNavigation");
    expect(anchor).toEqual({
      kind: "anchorNavigation",
      navigations: 3,
      anchors: [{ value: "pricing", events: 2 }],
      methods: [
        { value: "app", events: 1 },
        { value: "keyboard", events: 1 },
      ],
      actions: [{ value: "navigate", events: 2 }],
    });
    const ui = await read("uiInteraction");
    expect(ui).toEqual({
      kind: "uiInteraction",
      changes: 2,
      components: [{ value: "faq", events: 1 }],
      types: [{ value: "accordion", events: 1 }],
      actions: [{ value: "expand", events: 1 }],
      options: [{ value: "billing", events: 1 }],
    });
    expect(JSON.stringify([anchor, ui])).not.toMatch(
      /raw-secret|private|legacy|other_site|constructor|old/,
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

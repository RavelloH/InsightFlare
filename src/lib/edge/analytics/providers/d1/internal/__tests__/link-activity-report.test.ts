// @vitest-environment node
import { expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  LINK_REPORT_KEYS,
  linkDestinationFilter,
  linkReportKind,
} from "@/lib/dashboard/link-report";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { queryEventFieldValuesPageFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import type { Env } from "@/lib/edge/types";
import type { CanonicalJsonPath } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

it("counts exact link observations and disambiguates identical destination paths by host on real SQLite", async () => {
  const db = createMigratedDatabase();
  try {
    db.exec(`INSERT INTO site_identities(site_pk,site_id) VALUES(7,'my-site'),(8,'other-site');
     INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-121,NULL,'#internal_click'),(-122,NULL,'#contact_click'),(-123,NULL,'#share');
     INSERT INTO event_names(id,site_pk,name) VALUES(41,7,'#internal_click'),(42,7,'#contact_click'),(43,7,'#share');`);
    const add = (
      eventId: string,
      eventNameId: number,
      properties: object,
      sitePk = 7,
      occurredAt = 2500,
    ) =>
      insertFixtureEvent(db, {
        eventId,
        eventNameId,
        properties,
        sitePk,
        occurredAt,
      });
    add("same", -121, { path: "/docs", target: "same_tab", method: "link" });
    add("another-same", -121, {
      path: "/settings",
      target: "new_tab",
      method: "keyboard",
    });
    add("docs-a", -121, {
      path: "/docs",
      host: "a.example.com",
      target: "same_tab",
      method: "link",
    });
    add("docs-b", -121, {
      path: "/docs",
      host: "b.example.com",
      target: "same_tab",
      method: "link",
    });
    add(
      "docs-other",
      -121,
      {
        path: "/docs",
        host: "a.example.com",
        target: "same_tab",
        method: "link",
      },
      8,
    );
    add(
      "docs-outside",
      -121,
      {
        path: "/docs",
        host: "a.example.com",
        target: "same_tab",
        method: "link",
      },
      7,
      7500,
    );
    add("docs-legacy", 41, {
      path: "/docs",
      host: "a.example.com",
      target: "same_tab",
      method: "link",
    });
    add("contact", -122, { channel: "email", method: "link" });
    add("contact-legacy", 42, { channel: "phone", method: "link" });
    add("intent", -123, {
      channel: "native",
      method: "marked_link",
      action: "intent",
    });
    add("done", -123, {
      channel: "native",
      method: "app",
      action: "completed",
    });
    add("cancelled", -123, {
      channel: "native",
      method: "app",
      action: "cancelled",
    });
    add("legacy-share", 43, { channel: "native", action: "completed" });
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
    type K = keyof typeof LINK_REPORT_KEYS;
    const target = (k: K) => eventTargetFromKey(LINK_REPORT_KEYS[k])!;
    const field = async (k: K, path: string, filters = EMPTY_FILTER_DOCUMENT) =>
      (
        await queryEventFieldValuesPageFromD1(
          env,
          "my-site",
          window,
          filters,
          target(k),
          path,
          "string",
          16,
        )
      ).items.map((r) => [r.stringValue, r.events]);
    const summary = async (k: K) =>
      (
        await queryEventTypeOverviewFromD1(
          env,
          "my-site",
          window,
          EMPTY_FILTER_DOCUMENT,
          target(k),
          { includeBreakdowns: false },
        )
      ).summary.events;
    expect(
      await Promise.all(
        ["internal", "contact", "share"].map((k) => summary(k as K)),
      ),
    ).toEqual([4, 1, 3]);
    expect(await field("internal", "/host")).toEqual([
      ["a.example.com", 1],
      ["b.example.com", 1],
    ]);
    expect(
      await field(
        "internal",
        "/path",
        linkDestinationFilter(EMPTY_FILTER_DOCUMENT, ""),
      ),
    ).toEqual([
      ["/docs", 1],
      ["/settings", 1],
    ]);
    expect(
      await field(
        "internal",
        "/path",
        linkDestinationFilter(EMPTY_FILTER_DOCUMENT, "a.example.com"),
      ),
    ).toEqual([["/docs", 1]]);
    expect(
      await field(
        "internal",
        "/path",
        linkDestinationFilter(
          {
            version: EMPTY_FILTER_DOCUMENT.version,
            root: {
              kind: "condition",
              target: {
                kind: "event-payload",
                path: "/method" as CanonicalJsonPath,
              },
              operator: "eq",
              value: "keyboard",
            },
          },
          "",
        ),
      ),
    ).toEqual([["/settings", 1]]);
    expect(await field("contact", "/channel")).toEqual([["email", 1]]);
    expect(await field("share", "/action")).toEqual([
      ["cancelled", 1],
      ["completed", 1],
      ["intent", 1],
    ]);
    expect(linkReportKind("custom:#share")).toBeUndefined();
    expect(linkReportKind("#share")).toBeUndefined();
  } finally {
    db.close();
  }
});

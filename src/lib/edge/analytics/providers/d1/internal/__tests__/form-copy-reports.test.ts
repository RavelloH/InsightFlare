// @vitest-environment node
import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract";
import type { SystemEventTarget } from "@/lib/edge/analytics/contract/event-identity";
import {
  queryEventFieldsPageFromD1,
  queryEventFieldValuesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

import { insertFixtureEvent } from "./m3-event-fixture";

describe("form and clipboard report readers", () => {
  it("uses exact registered identities, keeps unlinked facts and deduplicates known visitors within each period/filter", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec(`INSERT INTO site_identities(site_pk,site_id) VALUES(7,'my-site'),(8,'other-site');
    INSERT INTO event_names(id,site_pk,name) VALUES(42,7,'#copy'),(43,7,'#form_submit');
    INSERT INTO visits(visit_id,site_id,site_pk,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname)
     VALUES('v','my-site',7,'known-1','s','closed',1000,5000,'/signup','example.test');`);
      expect(
        db
          .prepare(
            "SELECT id, site_pk, name FROM event_names WHERE id BETWEEN -108 AND -106 ORDER BY id DESC",
          )
          .all(),
      ).toEqual([
        { id: -106, site_pk: null, name: "#form_start" },
        { id: -107, site_pk: null, name: "#form_submit" },
        { id: -108, site_pk: null, name: "#copy" },
      ]);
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
          occurredAt: 2500,
          ...extra,
        });
      add(
        "form-start",
        -106,
        { formKey: "account", trigger: "input" },
        { visitId: "v" },
      );
      add(
        "form-start-unrelated",
        -106,
        { formKey: "newsletter", trigger: "change" },
        { visitorId: "known-2" },
      );
      add(
        "native-attempt",
        -107,
        {
          formKey: "account",
          outcome: "attempt",
          method: "native",
          durationMs: 0,
        },
        { visitId: "v" },
      );
      add(
        "declared-success",
        -107,
        {
          formKey: "account",
          outcome: "success",
          method: "app",
          durationMs: 500,
        },
        { visitId: "v" },
      );
      add("app-attempt", -107, {
        formKey: "unrelated",
        outcome: "attempt",
        method: "app",
      });
      add("failed-unknown", -107, {
        formKey: "unrelated",
        outcome: "failure",
        method: "app",
        reason: "network",
      });
      add("legacy-form", 43, {
        formKey: "legacy",
        outcome: "success",
        durationMs: 47,
      });
      add(
        "copy-native",
        -108,
        { elementKey: "example", method: "native", contentType: "code" },
        { visitId: "v" },
      );
      add(
        "copy-confirmed",
        -108,
        { elementKey: "example", method: "app", outcome: "confirmed" },
        { visitorId: "known-1" },
      );
      add("copy-without-key", -108, { method: "app", outcome: "intent" });
      add(
        "expired-copy",
        -108,
        { method: "app", outcome: "confirmed" },
        { occurredAt: 7500 },
      );
      add(
        "other-site",
        -108,
        { elementKey: "other", method: "app", outcome: "confirmed" },
        { sitePk: 8 },
      );
      add("legacy-copy", 42, { elementKey: "legacy", method: "native" });
      const env = {
        DB: createSqliteD1Database(db),
        DAILY_SALT_SECRET: "test",
      } as unknown as Env;
      const name = (name: string): SystemEventTarget => ({
        system: true,
        name,
      });
      const window = {
        startMs: 1000,
        endExclusiveMs: 7500,
        nowMs: 7500,
        timeZone: "UTC",
      };
      const field = (
        event: string,
        path: string,
        type = "string",
        filters = EMPTY_FILTER_DOCUMENT,
      ) =>
        queryEventFieldValuesPageFromD1(
          env,
          "my-site",
          window,
          filters,
          name(event),
          path,
          type,
          10,
        ).then((r) => r.items);
      const summary = async (event: string) =>
        queryEventTypeOverviewFromD1(
          env,
          "my-site",
          window,
          EMPTY_FILTER_DOCUMENT,
          name(event),
          { includeBreakdowns: false },
        ).then((r) => r.summary);
      expect(await summary("#form_start")).toMatchObject({
        events: 2,
        visitors: 2,
      });
      expect(await summary("#form_submit")).toMatchObject({
        events: 4,
        visitors: 1,
      });
      expect(await summary("#copy")).toMatchObject({ events: 3, visitors: 1 });
      const methods = await field("#form_submit", "/method");
      expect(methods.map((r) => [r.stringValue, r.events])).toEqual([
        ["app", 3],
        ["native", 1],
      ]);
      const outcomes = await field("#form_submit", "/outcome");
      expect(outcomes.map((r) => [r.stringValue, r.events])).toEqual([
        ["attempt", 2],
        ["failure", 1],
        ["success", 1],
      ]);
      const durations = await field("#form_submit", "/durationMs", "number");
      expect(durations.map((r) => [r.numberValue, r.events])).toEqual([
        [0, 1],
        [500, 1],
      ]);
      const observed = await queryEventFieldsPageFromD1(
        env,
        "my-site",
        window,
        EMPTY_FILTER_DOCUMENT,
        name("#form_submit"),
        20,
      );
      expect(
        observed.items.find((r) => r.path === "/durationMs"),
      ).toMatchObject({ events: 2 }); // omitted isn't zero
      expect(
        (await field("#copy", "/elementKey")).map((r) => [
          r.stringValue,
          r.events,
        ]),
      ).toEqual([["example", 2]]);
      expect(
        (await field("#copy", "/outcome")).map((r) => [
          r.stringValue,
          r.events,
        ]),
      ).toEqual([
        ["confirmed", 1],
        ["intent", 1],
      ]);
      const filters = parseFilterDsl(
        'event.payload("/formKey") eq "account"',
        analyticsFilterRegistry,
      );
      expect(
        (await field("#form_submit", "/outcome", "string", filters)).map(
          (r) => [r.stringValue, r.events],
        ),
      ).toEqual([
        ["attempt", 1],
        ["success", 1],
      ]);
    } finally {
      db.close();
    }
  });
});

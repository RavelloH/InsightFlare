import { describe, expect, it } from "vitest";

import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  buildV1VisitBindingRow,
  planLogDoVisit,
} from "@/lib/edge/ingest/v2/writers/visit-writer";
import type { NormalizedPageview } from "@/lib/edge/types";

function pageview(): NormalizedPageview {
  return {
    kind: "pageview",
    siteId: "site",
    visitId: "visit",
    visitorId: "visitor",
    sessionId: "session",
    previousVisitId: "",
    previousVisitStartedAt: null,
    startedAt: 1_000,
    receivedAt: 1_050,
    pathname: "/page",
    queryString: "",
    hashFragment: "",
    hostname: "example.com",
    title: "Page",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: true,
    country: "US",
    region: "",
    regionCode: "",
    city: "",
    continent: "NA",
    latitude: null,
    longitude: null,
    postalCode: "",
    metroCode: "",
    timezone: "",
    asOrganization: "",
    uaRaw: "",
    browser: "",
    browserVersion: "",
    os: "",
    osVersion: "",
    deviceType: "desktop",
    screenWidth: null,
    screenHeight: null,
    language: "en",
    userId: "",
    userName: "",
  } as NormalizedPageview;
}

describe("LogDO V1 VisitWriter", () => {
  it("uses the V1 two-statement shape at a fixed batch watermark", () => {
    const state = createReducerState();
    const record = pageview();
    applyCoreLine(state, {
      s: 1,
      t: 1_050,
      k: "pv",
      r: record,
      w: 30 * 60_000,
    });
    applyCoreLine(state, {
      s: 2,
      t: 2_200,
      k: "vis",
      r: {
        kind: "visibility",
        siteId: "site",
        visitId: "visit",
        visibilityState: "hidden",
        eventAt: 1_500,
        receivedAt: 2_200,
      },
    });
    const visit = state.visits.get("visit")!;
    expect(() =>
      buildV1VisitBindingRow({
        pageview: record,
        visit,
        updateReceivedAt: 2_200,
        batchTo: 1,
      }),
    ).toThrow("exceeds immutable");
    const row = buildV1VisitBindingRow({
      pageview: record,
      visit,
      updateReceivedAt: 2_200,
      batchTo: 2,
    });
    expect(row).toMatchObject({
      status: "hidden_pending",
      lastActivityAt: 1_500,
      isEU: 1,
      createdAt: 1,
      updatedAt: 2,
    });
    expect(planLogDoVisit(row, 4).map((statement) => statement.tag)).toEqual([
      "ingest.visits.upsert_state",
      "ingest.visits.update_details",
    ]);
  });
});

describe("LogDO terminal Visit index-sensitive updates", () => {
  it("matches V1 rows without rewriting indexed columns for duration-only and combined detail changes", async () => {
    const { readFileSync } = await import("node:fs");
    const { createDatabaseRuntime } = await import("@/lib/db");
    const { D1Harness } = await import("./v2-harness");
    const { prepareVisitStatements } =
      await import("@/lib/edge/ingest/visit-statement-builder");
    const baseline = new D1Harness(),
      optimized = new D1Harness();
    try {
      for (const d1 of [baseline, optimized]) {
        d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
        d1.db.exec(
          "INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site')",
        );
      }
      const oldDb = createDatabaseRuntime(baseline as unknown as D1Database);
      const newDb = createDatabaseRuntime(optimized as unknown as D1Database);
      const state = createReducerState(),
        record = pageview();
      applyCoreLine(state, {
        s: 1,
        t: 1050,
        k: "pv",
        r: record,
        w: 30 * 60_000,
      });
      const base = buildV1VisitBindingRow({
        pageview: record,
        visit: state.visits.get("visit")!,
        updateReceivedAt: 1050,
        batchTo: 1,
      });
      const terminal = {
        ...base,
        status: "complete",
        lastActivityAt: 2000,
        endedAt: 2000,
        finalizedAt: 2000,
        durationMs: 1000,
        durationSource: "leave",
        exitReason: "leave",
        updatedAt: 2,
      };
      const compare = async (row: typeof base) => {
        await oldDb.batch(prepareVisitStatements(row, 1));
        await newDb.batch(planLogDoVisit(row, 1));
        expect(optimized.db.prepare("SELECT * FROM visits").all()).toEqual(
          baseline.db.prepare("SELECT * FROM visits").all(),
        );
      };
      await compare(base);
      await compare({ ...terminal, userId: "identified", perfLcpMs: 321 });
      // Reject any UPDATE mentioning the indexed lifecycle columns. The
      // optimized SQL must not execute that statement when they match.
      optimized.db.exec(
        "CREATE TRIGGER guard_indexed BEFORE UPDATE OF status,last_activity_at ON visits BEGIN SELECT RAISE(ABORT,'unnecessary index update'); END",
      );
      await compare({
        ...terminal,
        durationMs: 2000,
        userId: "identified",
        perfLcpMs: 321,
        updatedAt: 3,
      });
      const patched = {
        ...terminal,
        endedAt: null,
        finalizedAt: null,
        durationMs: null,
        durationSource: "",
        exitReason: "",
        userId: "",
        perfLcpMs: null,
        updatedAt: 4,
      };
      await compare(patched);
      await compare({ ...patched, updatedAt: 5 });
      expect(
        optimized.db.prepare("SELECT updated_at FROM visits").get(),
      ).toEqual({ updated_at: 4 });
      await compare({ ...base, perfLcpMs: 999, updatedAt: 6 });
      expect(
        optimized.db.prepare("SELECT status,perf_lcp_ms FROM visits").get(),
      ).toEqual({ status: "complete", perf_lcp_ms: null });
      optimized.db.exec("DROP TRIGGER guard_indexed");
      // A failed second statement must not leave a half-applied transition.
      optimized.db.exec(
        "CREATE TRIGGER reject_details BEFORE UPDATE OF user_id ON visits BEGIN SELECT RAISE(ABORT,'detail failure'); END",
      );
      const before = optimized.db.prepare("SELECT * FROM visits").all();
      await expect(
        newDb.batch(
          planLogDoVisit(
            {
              ...terminal,
              status: "timeout",
              lastActivityAt: 3000,
              userId: "new",
            },
            1,
          ),
        ),
      ).rejects.toThrow("detail failure");
      expect(optimized.db.prepare("SELECT * FROM visits").all()).toEqual(
        before,
      );
      optimized.db.exec("DROP TRIGGER reject_details");
      await compare({
        ...terminal,
        status: "timeout",
        lastActivityAt: 3000,
        userId: "new",
      });
      const hidden = {
        ...base,
        visitId: "hidden",
        status: "hidden_pending",
        lastActivityAt: 2000,
        updatedAt: 2,
      };
      const hiddenFinal = {
        ...hidden,
        status: "complete",
        endedAt: 2000,
        finalizedAt: 2000,
        durationMs: 1000,
        durationSource: "hidden",
        exitReason: "hidden_timeout",
        updatedAt: 3,
        perfLcpMs: 123,
      };
      await compare(hidden);
      // If the subsequent details statement fails, the status-only update
      // must roll back with the rest of the atomic group.
      optimized.db.exec(
        "CREATE TRIGGER hidden_details_failure BEFORE UPDATE OF perf_lcp_ms ON visits BEGIN SELECT RAISE(ABORT,'hidden detail failure'); END",
      );
      const beforeHidden = optimized.db.prepare("SELECT * FROM visits").all();
      await expect(newDb.batch(planLogDoVisit(hiddenFinal, 1))).rejects.toThrow(
        "hidden detail failure",
      );
      expect(optimized.db.prepare("SELECT * FROM visits").all()).toEqual(
        beforeHidden,
      );
      optimized.db.exec("DROP TRIGGER hidden_details_failure");
      optimized.db.exec(
        "CREATE TRIGGER guard_activity BEFORE UPDATE OF last_activity_at ON visits BEGIN SELECT RAISE(ABORT,'unnecessary activity update'); END",
      );
      await compare(hiddenFinal);
      await compare({ ...hiddenFinal, updatedAt: 4 });
      await compare({ ...hiddenFinal, visitId: "first-terminal" });
      optimized.db.exec("DROP TRIGGER guard_activity");
      // A changed timestamp still requires the original upsert.
      await compare({
        ...hiddenFinal,
        lastActivityAt: 2500,
        endedAt: 2500,
        finalizedAt: 2500,
        durationMs: 1500,
        updatedAt: 5,
      });
      await compare({ ...hidden, updatedAt: 6 });
    } finally {
      baseline.close();
      optimized.close();
    }
  });
});

import { describe, expect, it } from "vitest";

import { applyCoreLine } from "@/lib/edge/ingest/v2/reducer";
import { createReducerState } from "@/lib/edge/ingest/v2/state";
import {
  buildV1VisitBindingRow,
  planV1Visit,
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
    expect(planV1Visit(row, 4).map((statement) => statement.tag)).toEqual([
      "ingest.visits.upsert_state",
      "ingest.visits.update_details",
    ]);
  });
});

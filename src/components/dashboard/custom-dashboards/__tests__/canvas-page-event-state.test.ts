import { describe, expect, it } from "vitest";

import { canvasDefaultTitle } from "@/components/dashboard/custom-dashboards/canvas-card-heading";
import {
  exploreColumnLabels,
  observedCanvasNote,
  pageEventCanvasState,
} from "@/components/dashboard/custom-dashboards/canvas-column-labels";
import {
  type DatasetTable,
  datasetValue,
  NULL_DATASET_VALUE,
} from "@/lib/analytics/dataset";
import { buildPrivateCanvasPageEventConversionCard } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("en");
const copy = messages.customDashboards.canvas.editor;
const ids = [
  "eventCount",
  "observedPageVisitors",
  "convertedPageVisitors",
  "conversionRate",
];

function overlap(
  values: readonly (number | null)[] | null,
  provider: object = {},
  metadata: object = {},
): DatasetTable {
  return {
    id: "q",
    kind: "table",
    columns: ids.map((id) => ({ id })),
    rows: values
      ? [
          {
            key: [],
            values: Object.fromEntries(
              ids.map((id, i) => {
                const value = values[i];
                return [
                  id,
                  value == null ? NULL_DATASET_VALUE : datasetValue(value),
                ];
              }),
            ),
          },
        ]
      : [],
    metadata: {
      completeness: "complete",
      truncated: false,
      cursor: null,
      precision: "exact",
      provider: {
        status: "observed",
        basis: "page-event-site-local-intersection",
        countsPrecision: "exact",
        ratePrecision: "exact",
        ...provider,
      },
      ...metadata,
    },
  } as unknown as DatasetTable;
}

describe("Page and event overlap on a card", () => {
  it("says whether the share is exact, rounded or has no visitors", () => {
    expect(pageEventCanvasState(overlap([3, 2, 1, 0.5]))).toBe("observed");
    const binary = { ratePrecision: "binary64" };
    expect(
      pageEventCanvasState(
        overlap([3, 3, 2, 2 / 3], binary, { precision: "approximate" }),
      ),
    ).toBe("observed-rounded");
    const none = { ratePrecision: "not-applicable" };
    expect(pageEventCanvasState(overlap([3, 0, 0, null], none))).toBe(
      "observed",
    );
    expect(
      pageEventCanvasState(overlap(null, { ...none, status: "empty-subject" })),
    ).toBe("empty-subject");
  });

  it("claims nothing when the result contradicts its own description", () => {
    const binary = { ratePrecision: "binary64" };
    for (const data of [
      undefined,
      overlap([3, 3, 2, 2 / 3], binary),
      overlap([3, 0, 0, null]),
      overlap([null, 2, 1, 0.5]),
      overlap([3, 2, 1, 0.5], { countsPrecision: "estimated" }),
      overlap([3, 2, 1, 0.5], {}, { completeness: "partial" }),
      overlap(null),
    ])
      expect(pageEventCanvasState(data)).toBeNull();
  });

  it("names the figures and an untitled card in words", () => {
    const card = buildPrivateCanvasPageEventConversionCard(
      "c",
      "",
      { type: "team", teamId: "team" },
      "custom:checkout",
    );
    const query = card?.queries[0];
    if (!card || query?.kind !== "explore") throw new Error("Expected a card");
    expect(exploreColumnLabels(query, "en")).toEqual({
      eventCount: copy.pageEventOccurrences,
      observedPageVisitors: copy.pageEventPopulation,
      convertedPageVisitors: copy.pageEventIntersectionCount,
      conversionRate: copy.pageEventFraction,
    });
    expect(canvasDefaultTitle(card, messages)).toBe(copy.pageEventIntersection);
    expect(canvasDefaultTitle({ ...card, title: "Mine" }, messages)).toBe(
      "Mine",
    );
  });

  it("tells an empty selection from sites without activity", () => {
    const empty = (reason: string) =>
      overlap(null, { status: "empty", reason });
    expect(observedCanvasNote("session", empty("empty_subject"))).toBe(
      "observedEmptyScope",
    );
    expect(observedCanvasNote("session", empty("no_observed_sessions"))).toBe(
      "observedEmptySessions",
    );
    expect(observedCanvasNote("visitor", empty("no_observed_visitors"))).toBe(
      "observedEmptyVisitors",
    );
    expect(observedCanvasNote("visitor", empty("no_observed_sessions"))).toBe(
      "observedEvidence",
    );
  });
});

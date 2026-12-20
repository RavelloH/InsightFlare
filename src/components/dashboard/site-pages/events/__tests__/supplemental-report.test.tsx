import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { SupplementalReport } from "@/components/dashboard/site-pages/events/supplemental-report";
import { getMessages } from "@/lib/i18n/messages";

const labels = getMessages("en").events.supplementalReports;
it("does not turn unavailable time into zero or fake a completion baseline", () => {
  const output = renderToStaticMarkup(
    <SupplementalReport
      kind="engagement"
      report={{
        kind: "engagement",
        segments: 0,
        validSegments: 0,
        activeMs: null,
        visibleMs: null,
        activeRatio: null,
        endReasons: [],
      }}
      loading={false}
      labels={labels}
      locale="en"
    />,
  );
  expect(output).toContain(labels.unavailable);
  expect(output).not.toContain("0%");
  expect(output).not.toContain("0 sec");
});
it("shows weighted share for the measured cohort and identifies its limitation", () => {
  const output = renderToStaticMarkup(
    <SupplementalReport
      kind="engagement"
      report={{
        kind: "engagement",
        segments: 2,
        validSegments: 2,
        activeMs: 700,
        visibleMs: 4000,
        activeRatio: 0.175,
        endReasons: [{ value: "leave", events: 2 }],
      }}
      loading={false}
      labels={labels}
      locale="en"
    />,
  );
  expect(output).toContain("17.5%");
  expect(output).toContain(labels.engagementNote);
  expect(output).toContain("leave");
});
it("shows only the approved key breakdown plus method/action, without claiming reading", () => {
  const output = renderToStaticMarkup(
    <SupplementalReport
      kind="anchorNavigation"
      report={{
        kind: "anchorNavigation",
        navigations: 1,
        anchors: [{ value: "pricing", events: 1 }],
        methods: [{ value: "keyboard", events: 1 }],
        actions: [{ value: "navigate", events: 1 }],
      }}
      loading={false}
      labels={labels}
      locale="en"
    />,
  );
  expect(output).toContain(labels.anchorNote);
  expect(output).toContain("pricing");
  expect(output).toContain("keyboard");
});

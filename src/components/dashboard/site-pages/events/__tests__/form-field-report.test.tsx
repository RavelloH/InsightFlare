import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { FormFieldReportCard } from "@/components/dashboard/site-pages/events/form-field-report";
import type { FormFieldReport } from "@/lib/edge/analytics/contract/operation-results";
import { getMessages } from "@/lib/i18n/messages";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("excludes missing validity from failure rate and presents absent duration explicitly", async () => {
  const host = document.createElement("div"),
    root = createRoot(host),
    labels = getMessages("en").events.formFieldReport;
  const data: FormFieldReport = {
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
        observed: 5,
        avgInteractions: 2.5,
      },
    ],
  };
  try {
    await act(async () =>
      root.render(
        <FormFieldReportCard
          labels={labels}
          report={data}
          loading={false}
          locale="en"
        />,
      ),
    );
    expect(host.textContent).toContain("Declared validation failure rate50%");
    expect(host.textContent).toContain("Validity not reported3");
    expect(host.textContent).toContain("Duration not reported1");
    expect(host.textContent).toContain("preferences / topic");
    expect(host.textContent).toContain("cannot be inferred");
    await act(async () =>
      root.render(
        <FormFieldReportCard
          labels={labels}
          report={{ ...data, passed: 0, failed: 0 }}
          loading={false}
          locale="en"
        />,
      ),
    );
    expect(host.textContent).toContain(
      "Declared validation failure rateUnavailable",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

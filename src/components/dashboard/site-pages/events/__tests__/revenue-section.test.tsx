import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RevenueSummaryView } from "@/components/dashboard/site-pages/events/revenue-section";
import { getMessages } from "@/lib/i18n/messages";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(element: ReactElement) {
  await act(async () => {
    root.render(element);
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const labels = getMessages("en").events.revenue;
const diagnostics = {
  unmatchedRefunds: 0,
  currencyMismatchedRefunds: 0,
  overRefundedOrders: 0,
};

describe("RevenueSummaryView", () => {
  it("renders each currency separately with exact minor-unit formatting", async () => {
    await render(
      <RevenueSummaryView
        locale="en"
        labels={labels}
        loading={false}
        failed={false}
        data={{
          currencies: [
            {
              currency: "JPY",
              exponent: 0,
              grossMinor: "500",
              refundsMinor: "0",
              netMinor: "500",
              orders: 1,
              refunds: 0,
              averageOrderValueMinor: "500",
              refundRateSameWindow: 0,
            },
            {
              currency: "USD",
              exponent: 2,
              grossMinor: "18014398509481983",
              refundsMinor: "999",
              netMinor: "18014398509480984",
              orders: 3,
              refunds: 1,
              averageOrderValueMinor: null,
              refundRateSameWindow: null,
            },
          ],
          diagnostics: { ...diagnostics, unmatchedRefunds: 2 },
        }}
      />,
    );
    const rows = Array.from(container.querySelectorAll("tbody tr")).map((row) =>
      Array.from(row.children).map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["JPY", "500", "0", "500", "1", "500", "0%"],
      [
        "USD",
        "180,143,985,094,819.83",
        "9.99",
        "180,143,985,094,809.84",
        "3",
        "—",
        "—",
      ],
    ]);
    expect(container.textContent).toContain(`${labels.unmatchedRefunds}: 2`);
    expect(container.textContent).not.toContain(labels.overRefundedOrders);
    // The section's own markup uses no rounded corners (project rule).
    expect(container.querySelector("table")?.outerHTML).not.toMatch(/rounded/);
  });

  it("shows empty and failure states", async () => {
    await render(
      <RevenueSummaryView
        locale="en"
        labels={labels}
        loading={false}
        failed={false}
        data={{ currencies: [], diagnostics }}
      />,
    );
    expect(container.textContent).toContain(labels.empty);
    expect(container.querySelector("table")).toBeNull();
    await render(
      <RevenueSummaryView
        locale="en"
        labels={labels}
        loading={false}
        failed
        data={undefined}
      />,
    );
    expect(container.textContent).toContain(labels.loadFailed);
    await render(
      <RevenueSummaryView
        locale="en"
        labels={labels}
        loading
        failed={false}
        data={undefined}
      />,
    );
    expect(
      container
        .querySelector("[data-testid=revenue-summary]")
        ?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(container.querySelector("table")).not.toBeNull();
  });
});

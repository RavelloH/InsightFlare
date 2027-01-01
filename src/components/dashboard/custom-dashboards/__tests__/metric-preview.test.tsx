import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { MetricPreview } from "@/components/dashboard/custom-dashboards/metric-preview";
import {
  compileMetric,
  type Metric,
  RECORDS,
} from "@/lib/custom-dashboards/presets/metrics";
import { getMessages } from "@/lib/i18n/messages";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/custom-dashboards/client/custom-analyses", () => ({
  readCustomAnalysisDraft: read,
}));
vi.mock(
  "@/components/dashboard/custom-dashboards/canvas-card",
  async (original: () => Promise<object>) => ({
    ...(await original()),
    CanvasCard: ({ card }: { card: { title: string } }) => (
      <figure>{card.title}</figure>
    ),
  }),
);

const cardOf = (title: string, groups: Metric["groups"] = []) => {
  const result = compileMetric({
    siteId: "site-a",
    eventKey: "custom:x",
    fields: [],
    metric: {
      operation: "count",
      conditions: [],
      groups,
      unit: { kind: "none" },
    },
    labels: {
      title,
      raw: (text) => text,
      share: "",
      matched: "",
      base: "",
    },
    counted: true,
  });
  if (!result.ok) throw new Error(result.problem.code);
  return result.card;
};
const rows = (...counts: number[]) => ({
  queries: [
    {
      status: "ok",
      current: {
        rows: counts.map((value) => ({
          key: [],
          values: { [RECORDS]: { kind: "value", value } },
        })),
      },
    },
  ],
});

it("shows the latest figure and how many records it was read from", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const client = new QueryClient();
  const show = (card: ReturnType<typeof cardOf>) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MetricPreview
            siteId="site-a"
            viewer="viewer"
            card={card}
            selection={{}}
            locale="en"
            messages={getMessages("en")}
          />
        </QueryClientProvider>,
      ),
    );
  try {
    read.mockResolvedValueOnce(rows(1200, 34));
    await show(cardOf("First"));
    await vi.waitFor(() =>
      expect(host.textContent).toBe("FirstRead from 1,234 records"),
    );
    expect(read.mock.calls[0]!.slice(0, 2)).toEqual(["site-a", "metric-1"]);
    // Reads once the writing pauses, not with every change.
    read.mockResolvedValueOnce(rows(5));
    await show(cardOf("Second", [{ kind: "page" }]));
    await show(cardOf("Third", [{ kind: "source" }]));
    expect(host.textContent).toContain("First");
    await act(async () => vi.advanceTimersByTime(1_000));
    await vi.waitFor(() =>
      expect(host.textContent).toBe("ThirdRead from 5 records"),
    );
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

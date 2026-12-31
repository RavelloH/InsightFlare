import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { PropertyPicker } from "@/components/dashboard/custom-dashboards/canvas-event-pickers";

const fetchFields = vi.hoisted(() => vi.fn());

vi.mock("@/lib/dashboard/client/data/events", () => ({
  fetchEventTypeFields: fetchFields,
}));
vi.mock("@/components/dashboard/common/searchable-picker", () => ({
  SearchablePicker: ({
    groups,
    onSearch,
    onChange,
  }: {
    groups: { items: { value: string; label: string }[] }[];
    onSearch: (value: string) => void;
    onChange: (value: string) => void;
  }) => {
    useEffect(() => onSearch(""), [onSearch]);
    return groups[0]!.items.map((item) => (
      <button key={item.value} onClick={() => onChange(item.value)}>
        {item.label}
      </button>
    ));
  },
}));

describe("Canvas property picker", () => {
  it("offers only usable numbers of the typed events", async () => {
    fetchFields.mockResolvedValue({
      data: {
        items: [
          { path: "/value", valueType: "number" },
          { path: "/plan", valueType: "string" },
          { path: "/items/*/price", valueType: "number" },
        ],
      },
    });
    const onPick = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <PropertyPicker
              siteId="site"
              locale="en"
              label="Property"
              targets={["purchase"]}
              numeric
              onPick={onPick}
            />
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() =>
        expect(host.querySelectorAll("button")).toHaveLength(1),
      );
      await act(async () => host.querySelector("button")!.click());

      expect(onPick).toHaveBeenCalledWith("/value", "number");
      expect(fetchFields.mock.calls[0]![4]).toMatchObject({
        eventKey: "custom:purchase",
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

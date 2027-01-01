import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LayerManagerProvider } from "../src/components/ui/layer/layer-manager";
import {
  TabbedDataTableView,
  type TabbedDataTableViewProps,
} from "../src/components/ui/tabbed-table/view";

vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Row = { key: string; value: number };

let container: HTMLDivElement;
let root: Root;

function setCoarsePointer(coarse: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: coarse && query === "(pointer: coarse)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  });
}

function render(props: Partial<TabbedDataTableViewProps<"all", Row, "value">>) {
  act(() => {
    root.render(
      <LayerManagerProvider>
        <TabbedDataTableView<"all", Row, "value">
          tabs={[{ value: "all", label: "All" }]}
          columns={[
            { key: "value", label: "Views", getValue: (row) => row.value },
          ]}
          rows={[{ key: "/pricing", value: 7 }]}
          state="ready"
          loadingLabel="Loading"
          emptyLabel="Empty"
          animate={false}
          {...props}
        />
      </LayerManagerProvider>,
    );
  });
}

const tapRow = () =>
  act(() => {
    document
      .querySelector("tbody tr")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

const button = (text: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (node) => node.textContent === text,
  );

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("tapped table rows", () => {
  it("clicks a row directly with a fine pointer", () => {
    setCoarsePointer(false);
    const onSelect = vi.fn();
    const onRowClick = vi.fn();
    render({
      onRowClick,
      getRowActions: () => [{ key: "filter", label: "Filter", onSelect }],
    });

    tapRow();

    expect(onRowClick).toHaveBeenCalledOnce();
    expect(button("Filter")).toBeUndefined();
  });

  it("offers the actions in a drawer instead on touch devices", () => {
    setCoarsePointer(true);
    const onSelect = vi.fn();
    const onRowClick = vi.fn();
    render({
      onRowClick,
      getRowActions: () => [{ key: "filter", label: "Filter", onSelect }],
    });

    tapRow();
    expect(onRowClick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();

    act(() => button("Filter")!.click());
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("copies the value of a row that has no click", async () => {
    setCoarsePointer(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render({});

    tapRow();
    await act(async () => button("Copy")!.click());

    expect(writeText).toHaveBeenCalledWith("/pricing");
    expect(button("Copied")).toBeDefined();
  });

  it("keeps the direct click of a table that declares no actions", () => {
    setCoarsePointer(true);
    const onRowClick = vi.fn();
    render({ onRowClick });

    tapRow();

    expect(onRowClick).toHaveBeenCalledOnce();
    expect(button("Copy")).toBeUndefined();
  });
});

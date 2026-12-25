import { act } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { AnimatedNumber } from "../src/components/ui/animated-number";
import { AutoResizer } from "../src/components/ui/auto-resizer";
import { AutoTransition } from "../src/components/ui/auto-transition";
import { DataTableSwitch } from "../src/components/ui/data-table-switch";
import { TableCell, TableHead, TableRow } from "../src/components/ui/table";

it("honors initial=false on SSR without hiding initial content", () => {
  expect(
    renderToStaticMarkup(
      <AutoTransition initial={false}>Visible</AutoTransition>,
    ),
  ).toContain("opacity:1");
  expect(
    renderToStaticMarkup(<AutoTransition initial>Entering</AutoTransition>),
  ).toContain("opacity:0");
});

it("does not remount unchanged children when the initial animation is disabled", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AutoTransition initial={false} transitionKey="stable">
          <span>First</span>
        </AutoTransition>,
      ),
    );
    const element = container.querySelector("span");
    expect(element).not.toBeNull();
    await act(async () =>
      root.render(
        <AutoTransition initial={false} transitionKey="stable">
          <span>Second</span>
        </AutoTransition>,
      ),
    );
    expect(container.querySelector("span")).toBe(element);
    expect(container.textContent).toBe("Second");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("shares AutoResizer observation, measures only enabled axes, and releases the last subscriber", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const observers: Array<{
    callback: ResizeObserverCallback;
    observe: ReturnType<typeof vi.fn>;
    unobserve: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      constructor(public callback: ResizeObserverCallback) {
        observers.push(this);
      }
    },
  );
  const reads: Array<{ id: string; axis: string }> = [];
  const sizeGetter = (axis: string) =>
    function (this: HTMLElement) {
      const id = this.firstElementChild?.id;
      if (this.parentElement?.dataset.slot === "auto-resizer" && id) {
        reads.push({ id, axis });
      }
      return 100;
    };
  const height = vi
    .spyOn(Element.prototype, "scrollHeight", "get")
    .mockImplementation(sizeGetter("height"));
  const width = vi
    .spyOn(Element.prototype, "scrollWidth", "get")
    .mockImplementation(sizeGetter("width"));
  const sample = (showWidth = true, showHeight = true) => (
    <>
      {showHeight && (
        <AutoResizer key="height">
          <span id="height">Height</span>
        </AutoResizer>
      )}
      {showWidth && (
        <AutoResizer key="width" animateHeight={false} animateWidth>
          <span id="width">Width</span>
        </AutoResizer>
      )}
      <AutoResizer key="none" animateHeight={false}>
        <span id="none">None</span>
      </AutoResizer>
    </>
  );
  try {
    await act(async () => root.render(sample()));
    expect(observers).toHaveLength(1);
    const observer = observers[0]!;
    expect(observer.observe).toHaveBeenCalledTimes(2);
    expect(reads).toEqual([
      { id: "height", axis: "height" },
      { id: "width", axis: "width" },
    ]);
    const heightContent = host.querySelector("#height")!.parentElement!;
    const entry: ResizeObserverEntry = {
      target: heightContent,
      contentRect: heightContent.getBoundingClientRect(),
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    };
    reads.length = 0;
    await act(async () => {
      observer.callback([entry], observer as unknown as ResizeObserver);
      observer.callback([entry], observer as unknown as ResizeObserver);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(reads).toEqual([{ id: "height", axis: "height" }]);
    await act(async () => root.render(sample(false)));
    expect(observer.unobserve).toHaveBeenCalledTimes(1);
    expect(observer.disconnect).not.toHaveBeenCalled();
    await act(async () => root.render(sample(false, false)));
    expect(observer.unobserve).toHaveBeenCalledTimes(2);
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    expect(host.textContent).toBe("None");
    await act(async () => root.render(sample()));
    expect(observers).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    height.mockRestore();
    width.mockRestore();
    vi.unstubAllGlobals();
    host.remove();
  }
});

it.each([
  { loading: true, hasContent: false, text: "Loading table" },
  { loading: false, hasContent: false, text: "Empty table" },
  { loading: false, hasContent: true, text: "Loaded row" },
])(
  "renders the initial management table visibly on SSR: $text",
  ({ loading, hasContent, text }) => {
    const markup = renderToStaticMarkup(
      <DataTableSwitch
        loading={loading}
        hasContent={hasContent}
        loadingLabel="Loading table"
        emptyLabel="Empty table"
        colSpan={1}
        header={
          <TableRow>
            <TableHead>Name</TableHead>
          </TableRow>
        }
        rows={
          <TableRow>
            <TableCell>Loaded row</TableCell>
          </TableRow>
        }
      />,
    );
    const host = document.createElement("div");
    host.innerHTML = markup;
    const resizer = host.querySelector<HTMLElement>(
      '[data-slot="auto-resizer"]',
    );
    expect(resizer).not.toBeNull();
    expect(resizer?.style.height).not.toBe("0px");
    const table = host.querySelector("table");
    expect(table?.textContent).toContain(text);
    expect(table?.textContent).toContain("Name");
    // A spinner can exist in the DOM but still be invisible until hydration.
    for (
      let element: HTMLElement | null = table;
      element;
      element = element.parentElement
    ) {
      expect(element.style.opacity).not.toBe("0");
      expect(element.style.height).not.toBe("0px");
    }
  },
);

it("preserves static number SSR markup and hydrates without mismatch", async () => {
  const render = (value: number) => (
    <AnimatedNumber
      value={value}
      continuous
      className="tabular-nums"
      style={{ color: "red" }}
    />
  );
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(render(12));
  expect(container.firstElementChild?.tagName).toBe("SPAN");
  expect(container.textContent).toBe("12");
  document.body.append(container);
  const errors = vi.fn();
  let root: Root | undefined;
  try {
    await act(async () => {
      root = hydrateRoot(container, render(12), { onRecoverableError: errors });
    });
    const element = container.querySelector("number-flow-react");
    expect(element).not.toBeNull();
    expect(element?.classList.contains("tabular-nums")).toBe(true);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    if (root) await act(async () => root!.unmount());
    container.remove();
  }
});

it("clamps AutoResizer width when animateWidth is false and preserves inline-flex measurement when animateWidth is true", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <>
          <AutoResizer className="custom-height">
            <div id="height-child">Height content</div>
          </AutoResizer>
          <AutoResizer animateWidth className="custom-width">
            <span id="width-child">Width content</span>
          </AutoResizer>
        </>,
      ),
    );

    const resizers = host.querySelectorAll<HTMLElement>(
      '[data-slot="auto-resizer"]',
    );
    expect(resizers).toHaveLength(2);

    const heightResizer = resizers[0]!;
    expect(heightResizer.className).toContain("min-w-0");
    expect(heightResizer.className).toContain("max-w-full");
    expect(heightResizer.className).toContain("custom-height");
    const heightInner = host.querySelector("#height-child")!.parentElement!;
    expect(heightInner.className).toContain("min-w-0");
    expect(heightInner.className).toContain("max-w-full");
    expect(heightInner.className).toContain("w-full");

    const widthResizer = resizers[1]!;
    expect(widthResizer.className).toContain("min-w-0");
    expect(widthResizer.className).toContain("max-w-full");
    expect(widthResizer.style.display).toBe("inline-flex");
    const widthInner = host.querySelector("#width-child")!.parentElement!;
    expect(widthInner.className).toBe("");
    expect(widthInner.style.display).toBe("inline-block");
    expect(widthInner.style.width).toBe("max-content");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

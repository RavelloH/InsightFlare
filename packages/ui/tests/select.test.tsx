import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LayerManagerProvider,
  OverlayFrame,
  useOverlayStackState,
} from "../src/components/ui/layer/layer-manager";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogTitle,
} from "../src/components/ui/responsive-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../src/components/ui/select";

vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

function SelectFixture() {
  return (
    <Select defaultOpen>
      <SelectTrigger>
        <SelectValue placeholder="Choose a value" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="one">One</SelectItem>
      </SelectContent>
    </Select>
  );
}

function selectContent() {
  return document.querySelector<HTMLElement>('[data-slot="select-content"]');
}

function StackProbe({ id }: { id: string }) {
  const { depth, framesAbove, framesBelow, isTopmost } =
    useOverlayStackState(id);
  return (
    <output
      data-stack-id={id}
      data-depth={depth}
      data-frames-above={framesAbove}
      data-frames-below={framesBelow}
      data-topmost={isTopmost}
    />
  );
}

async function render(element: React.ReactNode) {
  await act(async () => {
    root.render(element);
    await Promise.resolve();
  });
}

describe("Select floating layer", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("resolves ordinary page content to the page floating host", async () => {
    await render(
      <LayerManagerProvider>
        <SelectFixture />
      </LayerManagerProvider>,
    );

    expect(selectContent()?.closest("[data-layer-page-floating-host]")).toBe(
      document.querySelector("[data-layer-page-floating-host]"),
    );
  });

  it("resolves content to the current frame floating host", async () => {
    await render(
      <LayerManagerProvider>
        <OverlayFrame id="frame-a" kind="drawer" open>
          <SelectFixture />
        </OverlayFrame>
      </LayerManagerProvider>,
    );

    const content = selectContent();
    const host = content?.closest<HTMLElement>("[data-layer-host]");
    expect(host?.dataset.layerHost).toBe("floating");
    expect(host?.dataset.layerFrameId).toBe("frame-a");
    expect(content?.style.zIndex).toBe("");
  });

  it("opens, focuses and selects a floating option inside a real mobile ResponsiveDialog", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    const onChange = vi.fn();
    const onDialogChange = vi.fn();
    try {
      await render(
        <LayerManagerProvider>
          <ResponsiveDialog open onOpenChange={onDialogChange}>
            <ResponsiveDialogContent>
              <ResponsiveDialogTitle>Choose</ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                Select a value
              </ResponsiveDialogDescription>
              <Select onValueChange={onChange}>
                <SelectTrigger>
                  <SelectValue placeholder="Choose a value" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="one">One</SelectItem>
                </SelectContent>
              </Select>
            </ResponsiveDialogContent>
          </ResponsiveDialog>
        </LayerManagerProvider>,
      );
      const drawer = document.querySelector('[data-slot="drawer-content"]');
      expect(drawer).not.toBeNull();
      const trigger = drawer!.querySelector<HTMLButtonElement>(
        '[data-slot="select-trigger"]',
      )!;
      await act(async () => {
        trigger.focus();
        trigger.click();
      });
      const content = selectContent();
      expect(content).not.toBeNull();
      expect(
        content?.closest("[data-layer-host]")?.getAttribute("data-layer-host"),
      ).toBe("floating");
      expect(content?.closest('[aria-hidden="true"]')).toBeNull();
      await act(async () => content!.focus());
      expect(document.activeElement).toBe(content);
      expect(onDialogChange).not.toHaveBeenCalled();
      await act(async () =>
        content!.querySelector<HTMLElement>('[role="option"]')!.click(),
      );
      expect(onChange).toHaveBeenCalledWith("one");
      expect(onDialogChange).not.toHaveBeenCalled();
      expect(trigger.textContent).toContain("One");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
      });
    }
  });

  it("reports stack state from frame order", async () => {
    await render(
      <LayerManagerProvider>
        <OverlayFrame id="frame-a" kind="overlay" open>
          <StackProbe id="frame-a" />
          <OverlayFrame id="frame-b" kind="overlay" open>
            <StackProbe id="frame-b" />
          </OverlayFrame>
        </OverlayFrame>
      </LayerManagerProvider>,
    );

    expect(document.querySelector('[data-stack-id="frame-a"]')).toMatchObject({
      dataset: {
        depth: "0",
        framesAbove: "1",
        framesBelow: "0",
        topmost: "false",
      },
    });
    expect(document.querySelector('[data-stack-id="frame-b"]')).toMatchObject({
      dataset: {
        depth: "1",
        framesAbove: "0",
        framesBelow: "1",
        topmost: "true",
      },
    });
  });

  it("applies width clamping and single-line truncation classes on SelectTrigger", async () => {
    await render(
      <LayerManagerProvider>
        <Select defaultValue="long">
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="long">
              UTC-03:00 — America/Argentina/Buenos_Aires
            </SelectItem>
          </SelectContent>
        </Select>
      </LayerManagerProvider>,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-slot="select-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("min-w-0");
    expect(trigger?.className).toContain("max-w-full");
    expect(trigger?.className).toContain("overflow-hidden");
    expect(trigger?.className).toContain("*:data-[slot=select-value]:min-w-0");
    expect(trigger?.className).toContain("*:data-[slot=select-value]:truncate");
    expect(trigger?.className).not.toContain("line-clamp-1");

    const chevron = trigger?.querySelector("svg");
    expect(chevron).not.toBeNull();
    expect(chevron?.getAttribute("class")).toContain("shrink-0");
  });
});

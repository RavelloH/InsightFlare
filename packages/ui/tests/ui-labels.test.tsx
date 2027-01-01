import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbList,
} from "../src/components/ui/breadcrumb";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "../src/components/ui/dialog";
import { LayerManagerProvider } from "../src/components/ui/layer/layer-manager";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogTitle,
} from "../src/components/ui/responsive-dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "../src/components/ui/sheet";
import {
  Sidebar,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
} from "../src/components/ui/sidebar";
import { Spinner } from "../src/components/ui/spinner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import {
  DEFAULT_UI_LABELS,
  type UiLabels,
  UiLabelsProvider,
  useUiLabels,
} from "../src/components/ui/ui-labels";

vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

const LOCALE_LABEL_SETS: Record<"en" | "zh" | "zh-tw" | "ja", UiLabels> = {
  en: DEFAULT_UI_LABELS,
  zh: {
    sidebarTitle: "侧边栏",
    sidebarMobileDescription: "显示移动端侧边栏。",
    toggleSidebar: "切换侧边栏",
    close: "关闭",
    loading: "加载中",
    breadcrumb: "面包屑导航",
    more: "更多",
    copy: "复制",
    copied: "已复制",
    copyFailed: "复制失败",
  },
  "zh-tw": {
    sidebarTitle: "側邊欄",
    sidebarMobileDescription: "顯示行動端側邊欄。",
    toggleSidebar: "切換側邊欄",
    close: "關閉",
    loading: "載入中",
    breadcrumb: "麵包屑導航",
    more: "更多",
    copy: "複製",
    copied: "已複製",
    copyFailed: "複製失敗",
  },
  ja: {
    sidebarTitle: "サイドバー",
    sidebarMobileDescription: "モバイル用サイドバーを表示します。",
    toggleSidebar: "サイドバーを切り替え",
    close: "閉じる",
    loading: "読み込み中",
    breadcrumb: "パンくずリスト",
    more: "その他",
    copy: "コピー",
    copied: "コピーしました",
    copyFailed: "コピーに失敗しました",
  },
};

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: width < 768,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

async function render(element: React.ReactNode) {
  await act(async () => {
    root.render(element);
    await Promise.resolve();
  });
}

describe("UiLabelsProvider and localized UI primitives", () => {
  beforeEach(() => {
    setViewportWidth(1280);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders built-in English defaults when rendered without UiLabelsProvider", async () => {
    await render(
      <LayerManagerProvider>
        <TooltipProvider>
          <SidebarProvider>
            <SidebarTrigger />
            <SidebarRail />
          </SidebarProvider>
          <Spinner />
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbEllipsis />
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
          <Dialog defaultOpen>
            <DialogContent>
              <DialogTitle>Settings</DialogTitle>
              <DialogDescription>Manage settings</DialogDescription>
              <DialogFooter showCloseButton />
            </DialogContent>
          </Dialog>
          <Sheet defaultOpen>
            <SheetContent>
              <SheetTitle>Details</SheetTitle>
              <SheetDescription>Sheet description</SheetDescription>
            </SheetContent>
          </Sheet>
        </TooltipProvider>
      </LayerManagerProvider>,
    );

    expect(
      document.querySelector('[data-slot="sidebar-trigger"] .sr-only')
        ?.textContent,
    ).toBe("Toggle Sidebar");
    expect(
      document
        .querySelector('[data-slot="sidebar-rail"]')
        ?.getAttribute("aria-label"),
    ).toBe("Toggle Sidebar");
    expect(
      document.querySelector('[role="status"]')?.getAttribute("aria-label"),
    ).toBe("Loading");
    expect(
      document
        .querySelector('[data-slot="breadcrumb"]')
        ?.getAttribute("aria-label"),
    ).toBe("breadcrumb");
    expect(
      document.querySelector('[data-slot="breadcrumb-ellipsis"] .sr-only')
        ?.textContent,
    ).toBe("More");
    expect(
      document.querySelector('[data-slot="dialog-close"] .sr-only')
        ?.textContent,
    ).toBe("Close");
    expect(
      document.querySelector('[data-slot="dialog-footer"] button')?.textContent,
    ).toBe("Close");
    expect(
      document.querySelector('[data-slot="sheet-close"] .sr-only')?.textContent,
    ).toBe("Close");
  });

  it.each(Object.entries(LOCALE_LABEL_SETS))(
    "propagates localized labels for %s across all shared primitives",
    async (_locale, labels) => {
      await render(
        <UiLabelsProvider labels={labels}>
          <LayerManagerProvider>
            <TooltipProvider>
              <SidebarProvider>
                <SidebarTrigger />
                <SidebarRail />
              </SidebarProvider>
              <Spinner />
              <Breadcrumb>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <BreadcrumbEllipsis />
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
              <ResponsiveDialog defaultOpen>
                <ResponsiveDialogContent>
                  <ResponsiveDialogTitle>Dialog</ResponsiveDialogTitle>
                  <ResponsiveDialogDescription>
                    Description
                  </ResponsiveDialogDescription>
                  <ResponsiveDialogFooter showCloseButton />
                </ResponsiveDialogContent>
              </ResponsiveDialog>
              <Sheet defaultOpen>
                <SheetContent>
                  <SheetTitle>Sheet</SheetTitle>
                  <SheetDescription>Sheet details</SheetDescription>
                </SheetContent>
              </Sheet>
            </TooltipProvider>
          </LayerManagerProvider>
        </UiLabelsProvider>,
      );

      expect(
        document.querySelector('[data-slot="sidebar-trigger"] .sr-only')
          ?.textContent,
      ).toBe(labels.toggleSidebar);
      expect(
        document
          .querySelector('[data-slot="sidebar-rail"]')
          ?.getAttribute("aria-label"),
      ).toBe(labels.toggleSidebar);
      expect(
        document.querySelector('[role="status"]')?.getAttribute("aria-label"),
      ).toBe(labels.loading);
      expect(
        document
          .querySelector('[data-slot="breadcrumb"]')
          ?.getAttribute("aria-label"),
      ).toBe(labels.breadcrumb);
      expect(
        document.querySelector('[data-slot="breadcrumb-ellipsis"] .sr-only')
          ?.textContent,
      ).toBe(labels.more);
      expect(
        document.querySelector('[data-slot="dialog-close"] .sr-only')
          ?.textContent,
      ).toBe(labels.close);
      expect(
        document.querySelector('[data-slot="dialog-footer"] button')
          ?.textContent,
      ).toBe(labels.close);
      expect(
        document.querySelector('[data-slot="sheet-close"] .sr-only')
          ?.textContent,
      ).toBe(labels.close);
    },
  );

  it("localizes mobile Sidebar sheet title and description", async () => {
    setViewportWidth(390);
    const labels = LOCALE_LABEL_SETS.ja;

    await render(
      <UiLabelsProvider labels={labels}>
        <LayerManagerProvider>
          <TooltipProvider>
            <SidebarProvider>
              <SidebarTrigger />
              <Sidebar>
                <div>Nav content</div>
              </Sidebar>
            </SidebarProvider>
          </TooltipProvider>
        </LayerManagerProvider>
      </UiLabelsProvider>,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-slot="sidebar-trigger"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-mobile="true"] [data-slot="sheet-title"]')
        ?.textContent,
    ).toBe(labels.sidebarTitle);
    expect(
      document.querySelector(
        '[data-mobile="true"] [data-slot="sheet-description"]',
      )?.textContent,
    ).toBe(labels.sidebarMobileDescription);
  });

  it("allows explicit aria-label props to override context defaults", async () => {
    await render(
      <UiLabelsProvider labels={LOCALE_LABEL_SETS.zh}>
        <LayerManagerProvider>
          <TooltipProvider>
            <SidebarProvider>
              <SidebarTrigger aria-label="Custom trigger" />
              <SidebarRail aria-label="Custom rail" />
            </SidebarProvider>
            <Spinner aria-label="Custom loading" />
            <Breadcrumb aria-label="Custom breadcrumb" />
          </TooltipProvider>
        </LayerManagerProvider>
      </UiLabelsProvider>,
    );

    const trigger = document.querySelector('[data-slot="sidebar-trigger"]');
    expect(trigger?.getAttribute("aria-label")).toBe("Custom trigger");
    expect(trigger?.querySelector(".sr-only")?.textContent).toBe(
      "Custom trigger",
    );
    expect(
      document
        .querySelector('[data-slot="sidebar-rail"]')
        ?.getAttribute("aria-label"),
    ).toBe("Custom rail");
    expect(
      document.querySelector('[role="status"]')?.getAttribute("aria-label"),
    ).toBe("Custom loading");
    expect(
      document
        .querySelector('[data-slot="breadcrumb"]')
        ?.getAttribute("aria-label"),
    ).toBe("Custom breadcrumb");
  });

  it("merges partial overrides with parent context labels", async () => {
    let resolved: UiLabels | undefined;

    function Probe() {
      resolved = useUiLabels();
      return null;
    }

    await render(
      <UiLabelsProvider labels={LOCALE_LABEL_SETS.zh}>
        <UiLabelsProvider labels={{ close: "取消" }}>
          <Probe />
        </UiLabelsProvider>
      </UiLabelsProvider>,
    );

    expect(resolved).toEqual({
      ...LOCALE_LABEL_SETS.zh,
      close: "取消",
    });
  });
});

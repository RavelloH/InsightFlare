import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => (
    <div data-transition>{children}</div>
  ),
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => (
    <div data-resizer>{children}</div>
  ),
}));
vi.mock("@insightflare/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
vi.mock("@insightflare/ui/responsive-dialog", async () => {
  const { createContext, useContext } = await import("react");
  const Context = createContext({ open: false, change: (_: boolean) => {} });
  return {
    ResponsiveDialog: ({
      children,
      open,
      onOpenChange,
    }: {
      children: ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }) => (
      <Context.Provider value={{ open, change: onOpenChange }}>
        {children}
      </Context.Provider>
    ),
    ResponsiveDialogTrigger: ({ children }: { children: ReactNode }) => {
      const { change } = useContext(Context);
      return <span onClick={() => change(true)}>{children}</span>;
    },
    ResponsiveDialogContent: ({ children }: { children: ReactNode }) =>
      useContext(Context).open ? <div role="dialog">{children}</div> : null,
    ResponsiveDialogHeader: ({ children }: { children: ReactNode }) => (
      <header>{children}</header>
    ),
    ResponsiveDialogTitle: ({ children }: { children: ReactNode }) => (
      <h2>{children}</h2>
    ),
    ResponsiveDialogDescription: ({ children }: { children: ReactNode }) => (
      <p>{children}</p>
    ),
    ResponsiveDialogBody: ({ children }: { children: ReactNode }) => (
      <main>{children}</main>
    ),
    ResponsiveDialogFooter: ({ children }: { children: ReactNode }) => (
      <footer>{children}</footer>
    ),
  };
});

import { getMessages } from "@/lib/i18n/messages";

import {
  parseAnnotationDateTime,
  SiteAnnotationManager,
} from "./annotation-manager";

const copy = getMessages("en");
const row = {
  id: "r",
  siteId: "s",
  title: "Release",
  description: "Test",
  occurredAt: Date.parse("2026-11-29T00:00:00Z"),
  createdAt: "2026-11-29T00:00:00Z",
  updatedAt: "2026-11-29T00:00:00Z",
};
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
function respond(data: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json" },
  });
}
function click(text: string) {
  const button = Array.from(
    host.querySelectorAll<HTMLElement>('button,[role="button"]'),
  ).find(
    (el) =>
      el.getAttribute("aria-label") === text || el.textContent?.trim() === text,
  );
  if (!button) throw new Error("Missing button: " + text);
  return act(async () => {
    button.click();
  });
}
async function render(canManage: boolean) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SiteAnnotationManager
          messages={copy}
          locale="en"
          siteId="s"
          userId="u"
          canManage={canManage}
          range={{ from: row.occurredAt - 1, to: row.occurredAt + 1 }}
          timeZone="Asia/Shanghai"
        />
      </QueryClientProvider>,
    ),
  );
}
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});
describe("annotation manager", () => {
  it("uses reporting time zone and rejects non-existent DST wall-clock times", () => {
    expect(parseAnnotationDateTime("2026-11-29T08:00", "Asia/Shanghai")).toBe(
      row.occurredAt,
    );
    expect(
      parseAnnotationDateTime("2026-03-08T02:30", "America/New_York"),
    ).toBeNull();
    expect(parseAnnotationDateTime("2026-02-30T12:00", "UTC")).toBeNull();
  });
  it("fetches on open, allows read-only browsing without mutation controls", async () => {
    const fetcher = vi.fn().mockImplementation(async () =>
      respond({
        items: [row],
        pagination: {
          limit: 20,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    await render(false);
    expect(fetcher).not.toHaveBeenCalled();
    await click(copy.siteAnnotations.title);
    await vi.waitFor(() => expect(host.textContent).toContain("Release"));
    expect(host.textContent).toContain(copy.siteAnnotations.readOnly);
    expect(
      host.querySelector("[aria-label='Edit annotation: Release']"),
    ).toBeNull();
    expect(host.querySelector("[data-transition]")).not.toBeNull();
    expect(host.querySelector("[data-resizer]")).not.toBeNull();
    await click(copy.siteAnnotations.allHistory);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(String(fetcher.mock.calls[1][0])).not.toContain("from=");
  });
  it("requires an explicit delete confirmation and returns to the list", async () => {
    let deleted = false;
    const fetcher = vi
      .fn()
      .mockImplementation(async (_url: string, init: RequestInit) => {
        if (init.method === "DELETE") {
          deleted = true;
          return respond(undefined, 204);
        }
        const items = deleted ? [] : [row];
        return respond({
          items,
          pagination: {
            limit: 20,
            returned: items.length,
            hasMore: false,
            nextCursor: null,
          },
        });
      });
    vi.stubGlobal("fetch", fetcher);
    await render(true);
    await click(copy.siteAnnotations.title);
    await vi.waitFor(() => expect(host.textContent).toContain("Release"));
    const remove = host.querySelector(
      '[aria-label="Delete annotation: Release"]',
    );
    expect(remove?.tagName).toBe("DIV");
    expect(remove?.classList.contains("text-danger-text")).toBe(true);
    expect(host.querySelector('button[data-size^="icon"]')).toBeNull();
    await click(copy.siteAnnotations.deleteTitle + ": Release");
    expect(deleted).toBe(false);
    expect(host.textContent).toContain(copy.siteAnnotations.confirmDelete);
    await click(copy.siteAnnotations.delete);
    await vi.waitFor(() =>
      expect(host.textContent).toContain(copy.siteAnnotations.emptyRange),
    );
    expect(deleted).toBe(true);
  });

  it("keeps editor navigation and save in the same action footer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () =>
        respond({
          items: [row],
          pagination: {
            limit: 20,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        }),
      ),
    );
    await render(true);
    await click(copy.siteAnnotations.title);
    await click(copy.siteAnnotations.create);
    const save = Array.from(
      host.querySelectorAll<HTMLElement>('button,[role="button"]'),
    ).find(
      (button) => button.textContent?.trim() === copy.siteAnnotations.save,
    );
    const back = Array.from(
      host.querySelectorAll<HTMLElement>('button,[role="button"]'),
    ).find(
      (button) => button.textContent?.trim() === copy.siteAnnotations.back,
    );
    expect(save?.parentElement).toBe(back?.parentElement);
    expect(save?.hasAttribute("disabled")).toBe(true);
    expect(save?.querySelector("svg")).not.toBeNull();
    expect(back?.querySelector("svg")).not.toBeNull();
    expect(back?.getAttribute("type")).toBe("button");
    await click(copy.siteAnnotations.back);
    expect(host.textContent).toContain(copy.siteAnnotations.currentRange);
    for (const button of Array.from(host.querySelectorAll("button")))
      expect(button.querySelector("svg")).not.toBeNull();
  });
});

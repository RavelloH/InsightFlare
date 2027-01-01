import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { EventExample } from "@/components/dashboard/custom-dashboards/event-example";
import {
  BUSINESS,
  fieldsOf,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import type { EventExample as Example } from "@/lib/custom-dashboards/presets/examples";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("en");
const copy = messages.customAnalyses.metric.example;
const DAY = 86_400_000;
let host: HTMLDivElement;
let root: Root;

const show = (examples?: readonly Example[]) =>
  act(async () =>
    root.render(
      <LayerManagerProvider>
        <TooltipProvider>
          <EventExample
            read={{
              fields: fieldsOf(BUSINESS.quota),
              context: {
                visitors: "none",
                sessions: "none",
                pages: false,
                records: 30,
                twins: [],
              },
              open: false,
              examples,
            }}
            window={{
              preset: "custom",
              from: Date.UTC(2026, 11, 1),
              to: Date.UTC(2026, 11, 1) + 30 * DAY,
              interval: "day",
              timeZone: "UTC",
            }}
            locale="en"
            messages={messages}
          />
        </TooltipProvider>
      </LayerManagerProvider>,
    ),
  );
const press = (name: string) =>
  act(async () =>
    Array.from(host.querySelectorAll<HTMLElement>("button, [role=button]"))
      .find(
        (item) =>
          item.textContent === name || item.getAttribute("aria-label") === name,
      )!
      .click(),
  );

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows the records that were read, and what is not in them", async () => {
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const long = { value: { plan: "free" }, masked: false, cut: true };
  await show([
    { value: { plan: "pro", email: "•••" }, masked: true, cut: false },
    long,
  ]);
  expect(host.textContent).toMatch(/Dec 1\s–\s30, 2026/);
  expect(host.textContent).toContain(copy.masked);
  expect(host.textContent).not.toContain(copy.cut);
  expect(host.textContent).toContain('"pro"');
  // What is copied is what is shown, and never the record behind it.
  await press(messages.events.copyJson);
  expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual({
    plan: "pro",
    email: "•••",
  });
  await press("Record 2");
  expect(host.textContent).toContain('"free"');
  expect(host.textContent).toContain(copy.cut);
  expect(host.textContent).not.toContain(copy.masked);
  // Another reading may have fewer of them.
  await show([long]);
  expect(host.textContent).toContain('"free"');
  expect(host.textContent).not.toContain("Record 1");
  await press(copy.title);
  expect(host.querySelector("[inert]")).not.toBeNull();
});

it("says that a structure of single fields is no record", async () => {
  for (const examples of [undefined, []]) {
    await show(examples);
    expect(host.textContent).toContain(copy.built);
    expect(host.textContent).toContain("account_id");
  }
});

import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppMessages } from "@/lib/i18n/messages";

import { ListActivityNotice } from "./list-activity-notice";

vi.mock("@insightflare/ui/animated-number", () => ({
  AnimatedNumber: ({ value, suffix }: { value: number; suffix?: string }) => (
    <span data-slot="animated-number">
      {value}
      {suffix}
    </span>
  ),
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const messages = {
  listVisitorsActivity: "{count} visitors with new activity",
  listSessionsActivity: "{count} sessions with new activity",
  listEventsActivity: "{count} new events received",
  listActivityUnknown: "There may be new activity",
  listRefresh: "Refresh",
  listRefreshing: "Refreshing…",
  listRefreshError: "Refresh failed. Existing rows have been kept.",
} as AppMessages["realtime"];
const props = {
  messages,
  kind: "visitor" as const,
  enabled: true,
  count: 0,
  unknown: false,
  refreshing: false,
  fetching: false,
  refreshError: null,
  onRefresh: vi.fn(),
};
let cleanup: () => void = () => {};
afterEach(() => cleanup());
function render(
  overrides: Partial<ComponentProps<typeof ListActivityNotice>> = {},
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const update = (more: Partial<ComponentProps<typeof ListActivityNotice>>) =>
    act(() => root.render(<ListActivityNotice {...props} {...more} />));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  update(overrides);
  return { container, update };
}
describe("shared list activity notice", () => {
  it("renders no strip until activity and disappears when disabled", () => {
    const { container, update } = render();
    expect(
      container.querySelector("[data-slot=list-activity-notice]"),
    ).toBeNull();
    update({ count: 2 });
    expect(container.querySelector("button")?.textContent).toContain(
      "2 visitors with new activity",
    );
    update({ enabled: false, count: 2 });
    expect(container.querySelector("button")).toBeNull();
  });
  it("uses one full width action with the localized count and unknown notice", () => {
    const onRefresh = vi.fn();
    const { container, update } = render({
      kind: "session",
      count: 130,
      onRefresh,
    });
    const button = container.querySelector("button")!;
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(button.textContent).toContain("99+ sessions with new activity");
    expect(button.className).toContain("rounded-none");
    act(() => button.click());
    expect(onRefresh).toHaveBeenCalledOnce();
    update({ kind: "event", count: 3 });
    expect(button.textContent).toContain("3 new events received");
    update({ unknown: true, count: 3 });
    expect(button.textContent).toContain(messages.listActivityUnknown);
  });
  it("preserves the number and text node across a digit-width change", () => {
    const { container, update } = render({ kind: "session", count: 9 });
    const number = container.querySelector('[data-slot="animated-number"]');
    const icon = container.querySelector('[data-slot="list-activity-icon"]');
    update({ kind: "session", count: 10 });
    expect(container.querySelector('[data-slot="animated-number"]')).toBe(
      number,
    );
    expect(number?.textContent).toBe("10");
    expect(container.querySelector('[data-slot="list-activity-icon"]')).toBe(
      icon,
    );
    expect(container.querySelector("button")?.textContent).toContain(
      "10 sessions with new activity",
    );
    update({ kind: "session", count: 100 });
    expect(number?.textContent).toBe("99+");
    update({ kind: "session", count: 100, refreshing: true });
    expect(
      container.querySelector('[data-slot="list-activity-icon"]'),
    ).toBeNull();
    expect(container.querySelector('[data-slot="animated-number"]')).toBeNull();
    expect(
      container.querySelector('[data-slot="list-activity-spinner"]'),
    ).not.toBeNull();
    expect(container.querySelector("button")?.textContent).toBe(
      messages.listRefreshing,
    );
  });
  it("disables while refreshing or fetching and retains an accessible failure", () => {
    const { container, update } = render({ count: 1, refreshing: true });
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.querySelector("button")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(container.textContent).toContain(messages.listRefreshing);
    update({ count: 1, fetching: true });
    expect(container.querySelector("button")?.disabled).toBe(true);
    update({ refreshError: new Error("failed") });
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      messages.listRefreshError,
    );
    expect(container.querySelector("button")?.disabled).toBe(false);
  });
});

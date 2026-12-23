import { afterEach, describe, expect, it, vi } from "vitest";

import {
  rememberCanvasExpand,
  restoreCanvasExpand,
} from "@/components/dashboard/custom-dashboards/canvas-expand-focus";

function expand(dashboard = "dashboard-a", card = "card-a") {
  const button = document.createElement("button");
  button.textContent = "Expand";
  button.dataset.canvasExpandDashboard = dashboard;
  button.dataset.canvasExpandCard = card;
  document.body.appendChild(button);
  return button;
}
function unrelatedControl() {
  const button = document.createElement("button");
  button.textContent = "Save";
  document.body.appendChild(button);
  return button;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Canvas Focus return after a dashboard remount", () => {
  it("restores the mounted original from the closing scope without scheduling", () => {
    const original = expand();
    const scope = document.createElement("section");
    const close = unrelatedControl();
    scope.appendChild(close);
    document.body.appendChild(scope);
    close.focus();
    const defer = vi.fn();
    restoreCanvasExpand(
      rememberCanvasExpand(original, "dashboard-a", "card-a"),
      scope,
      defer,
    );
    expect(document.activeElement).toBe(original);
    expect(defer).not.toHaveBeenCalled();
  });

  it("selects the connected enabled same dashboard/card button, not different or disabled buttons", () => {
    const original = expand();
    const trigger = rememberCanvasExpand(original, "dashboard-a", "card-a");
    original.remove();
    expand("dashboard-b", "card-a");
    expand("dashboard-a", "card-b");
    expand().disabled = true;
    expand().setAttribute("aria-disabled", "true");
    const replacement = expand();
    const defer = vi.fn();
    restoreCanvasExpand(trigger, null, defer);
    expect(document.activeElement).toBe(replacement);
    expect(defer).not.toHaveBeenCalled();
  });

  it("waits at most one frame for the exact replacement when no trigger is connected", () => {
    const original = expand();
    const trigger = rememberCanvasExpand(original, "dashboard-a", "card-a");
    original.remove();
    const operations: (() => void)[] = [];
    restoreCanvasExpand(trigger, null, (next) => operations.push(next));
    expect(operations).toHaveLength(1);
    const replacement = expand();
    operations[0]!();
    expect(document.activeElement).toBe(replacement);
    expect(operations).toHaveLength(1);
  });

  it("does not steal a newly focused control, even if an exact replacement is now available", () => {
    const original = expand();
    const trigger = rememberCanvasExpand(original, "dashboard-a", "card-a");
    original.remove();
    const external = unrelatedControl();
    external.focus();
    const defer = vi.fn();
    restoreCanvasExpand(trigger, null, defer);
    expect(defer).not.toHaveBeenCalled();
    external.blur();
    restoreCanvasExpand(trigger, null, defer);
    expect(defer).toHaveBeenCalledOnce();
    expand();
    external.focus();
    defer.mock.calls[0]![0]();
    expect(document.activeElement).toBe(external);
  });

  it("cancels a pending restore when another route replaced the dashboard", () => {
    const original = expand();
    const trigger = rememberCanvasExpand(original, "dashboard-a", "card-a");
    original.remove();
    const defer = vi.fn();
    restoreCanvasExpand(trigger, null, defer);
    expect(defer).toHaveBeenCalledOnce();
    const { pathname, search, hash } = window.location;
    try {
      window.history.replaceState(null, "", "/unrelated-route");
      expand();
      defer.mock.calls[0]![0]();
      expect(document.activeElement).toBe(document.body);
    } finally {
      window.history.replaceState(null, "", pathname + search + hash);
    }
  });
});

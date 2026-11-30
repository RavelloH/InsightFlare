import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { Clickable } from "../src/components/ui/clickable";

it("activates via real click events on Enter and Space, but not when disabled", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClick = vi.fn();
  try {
    await act(async () =>
      root.render(<Clickable onClick={onClick}>Open</Clickable>),
    );
    const target = host.querySelector<HTMLElement>('[role="button"]')!;
    for (const key of ["Enter", " "]) {
      await act(async () =>
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
    }
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(
      onClick.mock.calls.every(
        ([event]) => event.type === "click" && !event.defaultPrevented,
      ),
    ).toBe(true);
    await act(async () =>
      root.render(
        <Clickable onClick={onClick} disabled>
          Open
        </Clickable>,
      ),
    );
    await act(async () =>
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await act(async () => target.click());
    expect(onClick).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

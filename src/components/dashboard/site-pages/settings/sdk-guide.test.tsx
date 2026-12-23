import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import { SDK_EXAMPLES, SdkGuide } from "./sdk-guide";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("copies each example exactly, one step at a time", async () => {
  const onCopy = vi.fn();
  const script = '<script defer src="https://a.test/script.js"></script>';
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const buttons = (selector: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
  try {
    await act(async () =>
      root.render(
        <SdkGuide
          copy={getMessages("en").siteSettings}
          script={script}
          onCopy={onCopy}
        />,
      ),
    );
    expect(container.querySelector("code")).toBeNull();
    for (const row of buttons("[data-slot=disclosure-trigger]"))
      await act(async () => row.click());
    // Setting names are filled in.
    expect(container.textContent).not.toMatch(/[{]\w+[}]/);
    for (const button of buttons("button[aria-label]"))
      await act(async () => button.click());
    const copied = onCopy.mock.calls.map(([code]) => code as string);
    expect(copied).toHaveLength(Object.keys(SDK_EXAMPLES).length);
    expect(copied).toContain(SDK_EXAMPLES.accept);
    expect(copied).toContain(SDK_EXAMPLES.decline);
    expect(copied).toContain(
      `<script>\n  window.insightflareOptions = { mode: "pending" };\n</script>\n${script}`,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

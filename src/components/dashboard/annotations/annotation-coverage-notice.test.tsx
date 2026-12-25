import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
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

import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import {
  getRuntimeMessages,
  loadRuntimeMessages,
} from "@/lib/i18n/runtime-messages";

import { AnnotationCoverageNotice } from "./annotation-coverage-notice";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("AnnotationCoverageNotice", () => {
  it("renders loadError and truncated copy from runtime messages for every locale", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      await loadRuntimeMessages(locale);
      const expected = getRuntimeMessages(locale).siteAnnotations;

      await act(async () => {
        root.render(
          <AnnotationCoverageNotice status="error" locale={locale} />,
        );
      });
      expect(host.querySelector('[role="status"]')?.textContent).toBe(
        expected.loadError,
      );

      await act(async () => {
        root.render(
          <AnnotationCoverageNotice status="truncated" locale={locale} />,
        );
      });
      expect(host.querySelector('[role="status"]')?.textContent).toBe(
        expected.truncated,
      );

      await act(async () => {
        root.render(<AnnotationCoverageNotice status="ok" locale={locale} />);
      });
      expect(host.querySelector('[role="status"]')).toBeNull();
    }
  });
});

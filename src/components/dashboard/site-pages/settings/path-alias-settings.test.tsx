import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import { formatPathAliases, PathAliasSettings } from "./path-alias-settings";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Tracking Settings path aliases", () => {
  it("previews only exact public paths, refuses invalid syntax, and saves or clears only alias pairs", async () => {
    const copy = getMessages("en").siteSettings.pathAliases;
    const saved = formatPathAliases({
      pathAliases: [{ from: "/docs/old", to: "/docs" }],
    });
    const onSave = vi.fn();
    function Settings() {
      const [value, onChange] = useState(saved);
      return (
        <PathAliasSettings
          copy={copy}
          value={value}
          saved={saved}
          policy={{ pathBlacklist: ["/blocked", "/private"] }}
          disabled={false}
          saving={false}
          onChange={onChange}
          onSave={onSave}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Settings />));
      const sample = container.querySelector("input")!;
      const editor = container.querySelector("textarea")!;
      const preview = container.querySelector("output")!;
      const button = container.querySelector("button")!;
      expect(preview.textContent).toBe("/docs");
      expect(button.disabled).toBe(true);
      const type = async (
        field: HTMLTextAreaElement | HTMLInputElement,
        text: string,
      ) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(field),
            "value",
          )!.set!.call(field, text);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      await type(sample, "/docs/old/child");
      expect(preview.textContent).toBe("/docs/old/child");
      await type(sample, "/docs/old?secret=1");
      expect(preview.textContent).toBe(copy.invalidSample);
      await type(sample, "/docs/old");
      await type(editor, "/docs/old | /blocked");
      expect(preview.textContent).toBe(copy.previewBlocked);
      await type(editor, "/private | /docs");
      await type(sample, "/private");
      expect(preview.textContent).toBe(copy.previewBlocked);
      await type(editor, "/a | /b\n/b | /a");
      expect(editor.getAttribute("aria-invalid")).toBe("true");
      expect(button.disabled).toBe(true);
      await type(editor, "/docs/old | /guide");
      await act(async () => button.click());
      expect(onSave).toHaveBeenLastCalledWith({
        pathAliases: [{ from: "/docs/old", to: "/guide" }],
      });
      await type(editor, "");
      await act(async () => button.click());
      expect(onSave).toHaveBeenLastCalledWith({ pathAliases: [] });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

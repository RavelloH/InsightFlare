import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import { formatPathAliases, PathAliasSettings } from "./path-alias-settings";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Tracking Settings path aliases", () => {
  it("previews bounded public paths, refuses invalid syntax, and saves or clears rules", async () => {
    const copy = getMessages("en").siteSettings.pathAliases;
    const saved = formatPathAliases({
      pathAliases: [{ from: "/docs/old", to: "/docs" }],
    });
    let persisted = saved;
    const onSave = vi.fn();
    function Settings() {
      const [value, onChange] = useState(persisted);
      return (
        <PathAliasSettings
          copy={copy}
          advancedCopy={getMessages("en").siteSettings.advanced}
          value={value}
          saved={persisted}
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
    const expand = () =>
      act(async () => container.querySelector("button")!.click());
    const status = () =>
      container
        .querySelector("[data-rule-status]")
        ?.getAttribute("data-rule-status");
    try {
      await act(async () => root.render(<Settings />));
      expect(container.querySelector("textarea")).toBeNull();
      expect(container.querySelector("[data-rule-status]")?.textContent).toBe(
        "Rules: 1",
      );
      await expand();
      const sample = container.querySelector("input")!;
      const editor = container.querySelector("textarea")!;
      const preview = container.querySelector("output")!;
      const button = container.querySelector<HTMLButtonElement>(
        "[data-slot=disclosure-content] button",
      )!;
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
      expect(status()).toBe("invalid");
      expect(button.disabled).toBe(true);
      await type(editor, "/docs/old | /guide");
      expect(status()).toBe("modified");
      await act(async () => button.click());
      expect(onSave).toHaveBeenLastCalledWith({
        pathAliases: [{ from: "/docs/old", to: "/guide" }],
      });
      await type(
        editor,
        "/products/{id} | /products/:id\n/products/404 | /blocked",
      );
      await type(sample, "/products/18");
      expect(preview.textContent).toBe("/products/:id");
      await type(sample, "/products/404");
      expect(preview.textContent).toBe(copy.previewBlocked);
      await act(async () => button.click());
      const numericAndExact = {
        pathAliases: [{ from: "/products/404", to: "/blocked" }],
        numericPathRules: [{ from: "/products/{id}", to: "/products/:id" }],
      };
      expect(onSave).toHaveBeenLastCalledWith(numericAndExact);
      expect(formatPathAliases(numericAndExact)).toBe(
        "/products/404 | /blocked\n/products/{id} | /products/:id",
      );
      await type(editor, "/products/{id}/{id} | /products");
      expect(button.disabled).toBe(true);
      await type(editor, "");
      await act(async () => button.click());
      expect(onSave).toHaveBeenLastCalledWith({ pathAliases: [] });
      persisted = formatPathAliases(numericAndExact);
      await act(async () => root.render(<Settings key="reopened" />));
      await expand();
      const reopenedEditor = container.querySelector("textarea")!;
      const reopenedSample = container.querySelector("input")!;
      const reopenedPreview = container.querySelector("output")!;
      const reopenedSave = container.querySelector<HTMLButtonElement>(
        "[data-slot=disclosure-content] button",
      )!;
      expect(reopenedEditor.value).toBe(persisted);
      expect(reopenedSave.disabled).toBe(true);
      await type(reopenedSample, "/products/18");
      expect(reopenedPreview.textContent).toBe("/products/:id");
      await type(
        reopenedEditor,
        persisted.replace("/products/:id", "/product-group"),
      );
      expect(reopenedPreview.textContent).toBe("/product-group");
      await act(async () => reopenedSave.click());
      expect(onSave).toHaveBeenLastCalledWith({
        pathAliases: numericAndExact.pathAliases,
        numericPathRules: [{ from: "/products/{id}", to: "/product-group" }],
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

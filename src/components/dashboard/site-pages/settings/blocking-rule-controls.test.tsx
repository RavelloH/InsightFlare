import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import { BlockingRuleRow } from "./blocking-rule-controls";
import { blockingErrors } from "./settings-draft";
import { blockingEditorValues } from "./settings-model";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("blocking rule row", () => {
  it("shows its state while closed and keeps edits when closed again", async () => {
    const copy = getMessages("en").siteSettings;
    const empty = blockingEditorValues(null);
    let conflict: string | undefined;
    let saved = "";
    function Settings() {
      const [value, onChange] = useState(saved);
      return (
        <BlockingRuleRow
          field="paths"
          icon={() => null}
          locale="en"
          copy={copy.blockingRulesFields.paths}
          advancedCopy={copy.advanced}
          dialogCopy={copy.blockingRulesDialogs}
          value={value}
          saved={saved}
          errors={blockingErrors({ ...empty, paths: value }).paths}
          conflict={conflict}
          disabled={false}
          onChange={onChange}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = () =>
      act(async () =>
        root.render(
          <LayerManagerProvider>
            <Settings />
          </LayerManagerProvider>,
        ),
      );
    const trigger = () => container.querySelector("button")!;
    const toggle = () => act(async () => trigger().click());
    const status = () =>
      container
        .querySelector("[data-rule-status]")
        ?.getAttribute("data-rule-status");
    const type = (text: string) =>
      act(async () => {
        const editor = container.querySelector("textarea")!;
        editor.value = text;
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    try {
      await render();
      expect(trigger().textContent).toContain(copy.advanced.unset);
      expect(container.querySelector("textarea")).toBeNull();

      await toggle();
      await type("/bad^");
      expect(status()).toBe("invalid");
      expect(
        container.querySelector("textarea")!.getAttribute("aria-invalid"),
      ).toBe("true");

      const rules = "# Staff only\n/admin/*\n\n-/admin/health";
      await type(rules);
      expect(status()).toBe("modified");
      await toggle();
      expect(container.querySelector("textarea")).toBeNull();
      await toggle();
      expect(container.querySelector("textarea")!.value).toBe(rules);

      // Comments and blank lines are not rules.
      saved = rules;
      await render();
      expect(status()).toBe("saved");
      expect(trigger().textContent).toContain("Rules: 2");

      conflict = "No effect";
      await render();
      expect(status()).toBe("invalid");
      expect(container.querySelector("[role=alert]")!.textContent).toBe(
        "No effect",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

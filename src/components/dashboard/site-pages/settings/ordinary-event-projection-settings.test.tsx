import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
import { describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";
import { pluginSettings } from "@/test/plugins";

import {
  formatOrdinaryEventRules,
  OrdinaryEventProjectionSettings,
  readOrdinaryEventDraft,
} from "./ordinary-event-projection-settings";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Tracking Settings ordinary event mapping", () => {
  it("previews locally, treats a direct destination as dropped and accepts only bounded rules", async () => {
    const copy = getMessages("en").siteSettings.ordinaryEvents;
    const saved = formatOrdinaryEventRules({
      rules: [
        {
          from: "signup_click",
          to: "signup_intent",
          fields: [
            { from: "plan", to: "tier", values: [{ from: "pro", to: "paid" }] },
          ],
        },
      ],
    });
    expect(formatOrdinaryEventRules(undefined)).toBe("");
    expect(formatOrdinaryEventRules({ invalid: true })).not.toBe("");
    let latest = saved;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const features = activePlugins(
      pluginSettings({
        customDom: {
          maxPerMinute: 5,
          rules: [
            {
              source: "if:analytics:card",
              target: "reserved_card",
              fields: [],
            },
          ],
        },
      }),
    );
    /** What saving would send, if there is something valid to send. */
    const pending = () => {
      const { draft, changed } = readOrdinaryEventDraft(
        latest,
        saved,
        features,
      );
      return changed && draft ? draft.config : null;
    };
    function TestEditor() {
      const [value, onChange] = useState(saved);
      return (
        <OrdinaryEventProjectionSettings
          copy={copy}
          advancedCopy={getMessages("en").siteSettings.advanced}
          value={value}
          saved={saved}
          features={features}
          onChange={(next) => {
            latest = next;
            onChange(next);
          }}
          disabled={false}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<TestEditor />));
      await act(async () => container.querySelector("button")!.click());
      const [editor, sample] = Array.from(
        container.querySelectorAll("textarea"),
      );
      const name = container.querySelector("input")!;
      const output = container.querySelector("output")!;
      const type = async (field: HTMLElement, text: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(field),
            "value",
          )!.set!.call(field, text);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      expect(container.textContent).toContain(copy.scope);
      expect(container.textContent).toContain(copy.destination);
      expect(pending()).toBeNull();
      expect(JSON.parse(output.textContent!)).toEqual({
        name: "signup_intent",
        properties: { tier: "paid" },
      });
      await type(
        sample!,
        JSON.stringify({ plan: "pro", ignored: "synthetic_fixture" }),
      );
      expect(JSON.parse(output.textContent!)).toEqual({
        name: "signup_intent",
        properties: { tier: "paid" },
      });
      await type(name, "signup_intent");
      expect(output.textContent?.trim()).toBe(copy.previewDropped);
      await type(name, "unmatched");
      expect(JSON.parse(output.textContent!)).toEqual({
        name: "unmatched",
        properties: { plan: "pro", ignored: "synthetic_fixture" },
      });
      await type(sample!, "[]");
      expect(output.textContent?.trim()).toBe(copy.invalidSample);
      await type(editor!, "signup_click | reserved_card");
      expect(editor!.getAttribute("aria-invalid")).toBe("true");
      expect(pending()).toBeNull();
      await type(
        editor!,
        "signup_click | signup_ready | plan: tier (pro=paid) | phone: value (a=b)",
      );
      expect(pending()).toBeNull();
      await type(
        editor!,
        "signup_click | signup_ready | plan: tier (pro=paid, free=free) | banner: group (blue=cool)",
      );
      expect(editor!.getAttribute("aria-invalid")).toBe("false");
      expect(pending()).toEqual({
        rules: [
          {
            from: "signup_click",
            to: "signup_ready",
            fields: [
              {
                from: "plan",
                to: "tier",
                values: [
                  { from: "pro", to: "paid" },
                  { from: "free", to: "free" },
                ],
              },
              {
                from: "banner",
                to: "group",
                values: [{ from: "blue", to: "cool" }],
              },
            ],
          },
        ],
      });
      await type(editor!, "");
      expect(pending()).toEqual({ rules: [] });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      fetchSpy.mockRestore();
    }
  });
});

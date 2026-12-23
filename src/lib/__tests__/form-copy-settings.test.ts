import {
  allowsFormCopyEvent,
  validFormCopyConfig,
} from "@insightflare/sdk-config/form-copy-settings";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
} from "@insightflare/sdk-config/settings";
import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";
describe("browser-only form/copy registry and site allowlists", () => {
  it("freezes event identities and rejects unknown fields or claims of native success", () => {
    for (const [name, id] of [
      ["#form_start", -106],
      ["#form_submit", -107],
      ["#copy", -108],
    ] as const) {
      const e = systemEventRegistry.get(name)!;
      expect([e.id, e.allowedSources]).toEqual([id, ["browser"]]);
      expect(e.validate({ privateValue: "no" }, () => undefined)).toBe(false);
    }
    const valid = (n: string, p: Record<string, unknown>) =>
      systemEventRegistry.get(n)!.validate(p, () => undefined);
    expect(valid("#copy", { method: "native", outcome: "confirmed" })).toBe(
      false,
    );
    expect(
      valid("#form_submit", {
        formKey: "a",
        method: "native",
        outcome: "success",
      }),
    ).toBe(false);
    expect(
      valid("#form_submit", {
        formKey: "a",
        method: "app",
        outcome: "failure",
        reason: "network",
        durationMs: 90,
      }),
    ).toBe(true);
    expect(
      valid("#form_start", { formKey: "user@example.org", trigger: "input" }),
    ).toBe(false);
  });
  it("strictly limits rules, types and selectors, including malformed edits", () => {
    for (const v of [
      { rules: [{ key: "a", selector: "body *" }] },
      { rules: [{ key: "a" }, { key: "a" }] },
      { rules: [{ key: "constructor" }] },
      { rules: [], other: 1 },
      { rules: [], startOn: ["change", "change"] },
    ]) {
      expect(validFormCopyConfig(v, "formInteraction")).toBe(false);
    }
    expect(
      isTrackerFeatureSettings({
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        clipboard: {
          rules: [{ key: "snippet", selector: ".sample", type: "code" }],
        },
      }),
    ).toBe(true);
  });
  it("rejects labels/types/triggers from another site or stale script", () => {
    const c = {
      formInteraction: { rules: [{ key: "contact", type: "contact" }] },
    };
    expect(
      allowsFormCopyEvent(c, "#form_start", {
        formKey: "contact",
        formType: "contact",
        trigger: "change",
      }),
    ).toBe(true);
    for (const p of [
      { formKey: "private", formType: "contact", trigger: "change" },
      { formKey: "contact", formType: "contact", trigger: "focus" },
      { formKey: "contact", formType: "checkout", trigger: "change" },
    ])
      expect(allowsFormCopyEvent(c, "#form_start", p)).toBe(false);
  });
});

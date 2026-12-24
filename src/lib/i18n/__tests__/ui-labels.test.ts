import { describe, expect, it, vi } from "vitest";

import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

describe("resolveUiLabels", () => {
  it("falls back to undefined without throwing when runtime messages are not loaded", async () => {
    vi.resetModules();
    const { resolveUiLabels } = await import("@/lib/i18n/ui-labels");

    expect(resolveUiLabels("ja")).toBeUndefined();
    expect(resolveUiLabels("zh")).toBeUndefined();
    expect(resolveUiLabels("zh-tw")).toBeUndefined();
    expect(resolveUiLabels("en")).toBeUndefined();
  });

  it("resolves localized UI primitive labels for all supported locales once preloaded", async () => {
    vi.resetModules();
    const { preloadPathMessages } = await import("@/lib/i18n/runtime-messages");
    const { resolveUiLabels } = await import("@/lib/i18n/ui-labels");

    for (const locale of SUPPORTED_LOCALES) {
      await preloadPathMessages(`/${locale}/app`);
      expect(resolveUiLabels(locale)).toEqual(getMessages(locale).uiPrimitives);
    }

    const english = getMessages("en").uiPrimitives;
    for (const locale of ["zh", "zh-tw", "ja"] as const) {
      const localized = resolveUiLabels(locale);
      expect(localized).toBeDefined();
      expect(localized?.sidebarTitle).not.toBe(english.sidebarTitle);
      expect(localized?.sidebarMobileDescription).not.toBe(
        english.sidebarMobileDescription,
      );
      expect(localized?.toggleSidebar).not.toBe(english.toggleSidebar);
      expect(localized?.close).not.toBe(english.close);
      expect(localized?.loading).not.toBe(english.loading);
      expect(localized?.breadcrumb).not.toBe(english.breadcrumb);
      expect(localized?.more).not.toBe(english.more);
    }
  });
});

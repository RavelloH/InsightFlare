import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChartContainer, ChartTooltipContent } from "@insightflare/ui/chart";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { describe, expect, it, vi } from "vitest";

import { SavedFilterSelect } from "@/components/dashboard/filters/saved-filter-controls";
import { readConfigState } from "@/components/dashboard/site-pages/settings/settings-draft";
import { TrackerPlugins } from "@/components/dashboard/site-pages/settings/tracker-plugins";
import { intlLocale } from "@/lib/dashboard/format";
import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { formatNotificationNumber } from "@/lib/notifications/email-format";

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children?: ReactNode }) => (
      <div>{children}</div>
    ),
  };
});

describe("Finding 4: BCP 47 locale-aware formatting", () => {
  it("maps every app locale to its full BCP 47 tag", () => {
    expect(intlLocale("en")).toBe("en-US");
    expect(intlLocale("zh")).toBe("zh-CN");
    expect(intlLocale("zh-tw")).toBe("zh-TW");
    expect(intlLocale("ja")).toBe("ja-JP");
  });

  it("formats notification numbers consistently across all four app locales", () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(formatNotificationNumber(12345.67, locale)).toBe(
        Math.trunc(12345.67).toLocaleString(intlLocale(locale)),
      );
    }
  });

  it("formats numeric tooltip values in ChartTooltipContent using the provided BCP 47 locale", () => {
    const expectedDe = new Intl.NumberFormat("de-DE").format(12345.67);
    const deHtml = renderToStaticMarkup(
      <ChartContainer config={{ views: { label: "Views", color: "#000" } }}>
        <ChartTooltipContent
          active
          locale="de-DE"
          payload={[
            {
              name: "views",
              dataKey: "views",
              value: 12345.67,
              color: "#000",
              payload: { views: 12345.67 },
            },
          ]}
        />
      </ChartContainer>,
    );
    expect(deHtml).toContain(expectedDe);

    for (const locale of SUPPORTED_LOCALES) {
      const bcp47 = intlLocale(locale);
      const expected = new Intl.NumberFormat(bcp47).format(9876.5);
      const html = renderToStaticMarkup(
        <ChartContainer config={{ views: { label: "Views", color: "#000" } }}>
          <ChartTooltipContent
            active
            locale={bcp47}
            payload={[
              {
                name: "views",
                dataKey: "views",
                value: 9876.5,
                color: "#000",
                payload: { views: 9876.5 },
              },
            ]}
          />
        </ChartContainer>,
      );
      expect(html).toContain(expected);
    }
  });

  it("passes intlLocale(locale) when formatting selected plugin counts in TrackerPlugins", () => {
    const spy = vi.spyOn(Number.prototype, "toLocaleString");
    const defaultPlugins = readConfigState(undefined).draft.plugins;
    try {
      for (const locale of SUPPORTED_LOCALES) {
        spy.mockClear();
        const messages = getMessages(locale);
        renderToStaticMarkup(
          <TrackerPlugins
            value={defaultPlugins}
            saved={defaultPlugins}
            onChange={() => {}}
            trackingStrength="smart"
            unavailable={false}
            locked={false}
            locale={locale}
            copy={messages.siteSettings.plugins}
          />,
        );
        expect(spy).toHaveBeenCalledWith(intlLocale(locale));
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("accepts locale prop on SavedFilterSelect across all locales", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const html = renderToStaticMarkup(
        <LayerManagerProvider>
          <SavedFilterSelect
            audience="private-dashboard"
            locale={locale}
            messages={messages}
            savedFilterTriggerKey="none"
            savedFilterTriggerLabel={messages.filterBuilder.noSavedFilter}
            savedFilters={[]}
            savedFiltersLoading={false}
            onApplySavedFilter={() => {}}
            onApplySystemPreset={() => {}}
            onClearSavedFilter={() => {}}
          />
        </LayerManagerProvider>,
      );
      expect(html).toContain(messages.filterBuilder.filterLibrary.choose);
    }
  });
});

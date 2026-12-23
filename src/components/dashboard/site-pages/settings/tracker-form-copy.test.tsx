import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_FILE_DOWNLOADS } from "@insightflare/sdk-config/file-download";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
} from "@insightflare/sdk-config/settings";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import { TrackerPlugins } from "./tracker-plugins";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** Sizes are measured in the background. */
const settled = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    check();
  }, 4000);

describe("per-plugin layout", () => {
  it.each(["en", "ja", "zh", "zh-tw"] as const)(
    "shows each plugin once under a localized heading in %s",
    async (locale) => {
      const copy = getMessages(locale).siteSettings.plugins;
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <TrackerPlugins
              value={DEFAULT_TRACKER_FEATURE_SETTINGS}
              saved={DEFAULT_TRACKER_FEATURE_SETTINGS}
              onChange={() => {}}
              outbound={false}
              savedOutbound={false}
              onOutboundChange={() => {}}
              sampleRate={0}
              savedSampleRate={0}
              onSampleRateChange={() => {}}
              trackingStrength="strong"
              unavailable={false}
              locked={false}
              copy={copy}
            />,
          ),
        );
        const groups = Array.from(
          container.querySelectorAll("[data-plugin-group]"),
        );
        expect(
          groups.map((group) => group.getAttribute("data-plugin-group")),
        ).toEqual([
          "collection",
          "links",
          "forms",
          "media",
          "integrations",
          "privacy",
        ]);
        expect(
          groups.map((group) => group.querySelector("h3")?.textContent?.trim()),
        ).toEqual(Object.values(copy.groups));
        for (const group of groups) {
          const heading = group.querySelector("h3");
          expect(heading?.textContent?.trim()).not.toBe("");
          expect(group.getAttribute("aria-labelledby")).toBe(heading?.id);
        }
        const cards = Array.from(
          container.querySelectorAll("[data-tracker-plugin]"),
        );
        expect(
          cards.map((card) => card.getAttribute("data-tracker-plugin")).sort(),
        ).toEqual([...TRACKER_FEATURES].sort());
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );
});

describe("finding plugins and their sizes", () => {
  const copy = getMessages("en").siteSettings.plugins;
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    function Settings() {
      const [value, onChange] = useState<TrackerFeatureSettings>(
        DEFAULT_TRACKER_FEATURE_SETTINGS,
      );
      return (
        <TrackerPlugins
          value={value}
          saved={DEFAULT_TRACKER_FEATURE_SETTINGS}
          onChange={onChange}
          outbound={false}
          savedOutbound={false}
          onOutboundChange={() => {}}
          sampleRate={0}
          savedSampleRate={0}
          onSampleRateChange={() => {}}
          trackingStrength="strong"
          unavailable={false}
          locked={false}
          copy={copy}
        />
      );
    }
    await act(async () =>
      root.render(
        <LayerManagerProvider>
          <Settings />
        </LayerManagerProvider>,
      ),
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const card = (feature: string) =>
    container.querySelector<HTMLElement>(`[data-tracker-plugin="${feature}"]`)!;
  const shown = () =>
    Array.from(container.querySelectorAll("[data-tracker-plugin]"))
      .filter((item) => !item.closest("[hidden]"))
      .map((item) => item.getAttribute("data-tracker-plugin"));
  const total = () =>
    Number(
      container
        .querySelector("[data-plugin-total]")!
        .getAttribute("data-plugin-total"),
    );
  const size = (feature: string) =>
    Number(
      card(feature)
        .querySelector("[data-plugin-bytes]")!
        .getAttribute("data-plugin-bytes"),
    );
  const toggle = (feature: string) =>
    act(async () =>
      card(feature).querySelector<HTMLElement>("[role=switch]")!.click(),
    );
  const type = (input: HTMLInputElement | HTMLTextAreaElement, text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(input),
        "value",
      )!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const search = (text: string) =>
    type(
      container.querySelector<HTMLInputElement>("input[type=search]")!,
      text,
    );

  it("shows what the script and each plugin weigh, and updates them", async () => {
    await settled(() => expect(total()).toBeGreaterThan(0));
    const before = total();
    const vimeo = size("vimeo");
    await toggle("youtube");
    await settled(() => expect(total()).toBeGreaterThan(before));
    // The player code is there now, so Vimeo needs less.
    expect(size("vimeo")).toBeLessThan(vimeo);
    await toggle("youtube");
    await settled(() => expect(total()).toBe(before));
  });

  it("filters by text and state without dropping unfinished edits", async () => {
    expect(shown()).toHaveLength(TRACKER_FEATURES.length);
    await search("YouTube");
    expect(shown()).toEqual(["youtube"]);
    await toggle("youtube");
    const node = card("youtube");
    await search("no such plugin");
    expect(shown()).toEqual([]);
    expect(container.querySelector("[role=status]")?.textContent).toBe(
      copy.filters.empty,
    );
    await search("");
    expect(card("youtube")).toBe(node);
    const changed = Array.from(
      container.querySelectorAll<HTMLElement>("[role=tab]"),
    ).find((item) => item.textContent?.startsWith(copy.filters.changed))!;
    await act(async () => {
      changed.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      changed.click();
    });
    expect(shown()).toEqual(["youtube"]);
  });

  it("only notes page-level switching where it is unavailable", () => {
    const noted = Array.from(
      container.querySelectorAll("[data-tracker-plugin]"),
    )
      .filter((item) =>
        item
          .querySelector("[data-plugin-metadata]")!
          .textContent!.includes(copy.metadata.projectOnly),
      )
      .map((item) => item.getAttribute("data-tracker-plugin"));
    expect(noted).toEqual(["cmp", "debug", "deferred", "queue"]);
  });
});

describe("per-plugin form and copy settings", () => {
  it("editing File Downloads updates only downloads, not File Selection", async () => {
    const copy = getMessages("en").siteSettings.plugins;
    const edited = vi.fn();
    const initial: TrackerFeatureSettings = {
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      fileDownloads: {
        ...DEFAULT_FILE_DOWNLOADS,
        allowedPaths: ["/docs/old.pdf"],
      },
      fileSelection: {
        rules: [{ key: "attachment", formKey: "intake", sizeBucket: true }],
      },
    };
    function Settings() {
      const [value, onChange] = useState(initial);
      return (
        <TrackerPlugins
          value={value}
          saved={initial}
          onChange={(next) => {
            edited(next);
            onChange(next);
          }}
          outbound={false}
          savedOutbound={false}
          onOutboundChange={() => {}}
          sampleRate={0}
          savedSampleRate={0}
          onSampleRateChange={() => {}}
          trackingStrength="strong"
          unavailable={false}
          locked={false}
          copy={copy}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <LayerManagerProvider>
            <Settings />
          </LayerManagerProvider>,
        ),
      );
      const downloads = container.querySelector<HTMLTextAreaElement>(
        "#site-settings-downloads-allowedPaths",
      )!;
      const selections = () =>
        Array.from(
          container.querySelectorAll<HTMLInputElement>(
            '[data-tracker-plugin="fileSelection"] [data-rule-row] input:not([type=checkbox])',
          ),
        ).map((input) => input.value);
      expect(downloads.value).toBe("/docs/old.pdf");
      expect(selections()).toEqual(["attachment", "intake"]);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(downloads, "/docs/new.pdf");
        downloads.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(selections()).toEqual(["attachment", "intake"]);
      expect(edited).toHaveBeenLastCalledWith({
        ...initial,
        fileDownloads: {
          ...DEFAULT_FILE_DOWNLOADS,
          allowedPaths: ["/docs/new.pdf"],
        },
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("marks enabled plugins that saved blocking rules keep out of the script", async () => {
    const copy = getMessages("en").siteSettings.plugins;
    const value: TrackerFeatureSettings = {
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      pwa: true,
      notFound: { configuredPaths: ["/404"] },
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (allowed: boolean) =>
      act(async () =>
        root.render(
          <TrackerPlugins
            value={value}
            saved={value}
            onChange={() => {}}
            outbound={false}
            savedOutbound={false}
            onOutboundChange={() => {}}
            withheldUrlsAllowed={allowed}
            sampleRate={0}
            savedSampleRate={0}
            onSampleRateChange={() => {}}
            trackingStrength="strong"
            unavailable={false}
            locked={false}
            copy={copy}
          />,
        ),
      );
    const marked = (feature: string) =>
      container
        .querySelector(`#tracker-plugin-${feature}-status`)!
        .textContent!.includes(copy.status.rulesBlocked);
    try {
      await render(false);
      expect(marked("pwa")).toBe(true);
      for (const feature of ["notFound", "pageview", "clipboard"])
        expect(marked(feature), feature).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("brings every plugin's configuration back when it is switched off and on", async () => {
    const copy = getMessages("en").siteSettings.plugins;
    const markers = [{ key: "pricing", selector: ".pro" }];
    const initial: TrackerFeatureSettings = {
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      elementClick: { markers },
      elementImpression: {
        markers,
        threshold: 75,
        minVisibleMs: 2000,
        maxObserved: 10,
      },
      internalLinks: { paths: ["/pricing"], hosts: [], keys: ["cta"] },
      formInteraction: { rules: [{ key: "signup", type: "signup" }] },
      fileSelection: { rules: [{ key: "attachment" }] },
      notFound: { configuredPaths: ["/404"] },
      fileDownloads: {
        ...DEFAULT_FILE_DOWNLOADS,
        extensions: ["pdf"],
        allowedPaths: ["/docs/a.pdf"],
      },
      commerce: {
        maxPerMinute: 5,
        quoteCurrency: false,
        itemKeys: [],
        categories: [],
        targets: { begin_checkout: "checkout" },
      },
      cmp: { provider: "explicit", category: "stats", timeoutMs: 5000 },
    };
    let current = initial;
    function Settings() {
      const [value, onChange] = useState(initial);
      current = value;
      return (
        <TrackerPlugins
          value={value}
          saved={DEFAULT_TRACKER_FEATURE_SETTINGS}
          onChange={onChange}
          outbound={false}
          savedOutbound={false}
          onOutboundChange={() => {}}
          sampleRate={0}
          savedSampleRate={0}
          onSampleRateChange={() => {}}
          trackingStrength="strong"
          unavailable={false}
          locked={false}
          copy={copy}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <LayerManagerProvider>
            <Settings />
          </LayerManagerProvider>,
        ),
      );
      for (const feature of [
        "elementClick",
        "elementImpression",
        "internalLinks",
        "formInteraction",
        "fileSelection",
        "notFound",
        "fileDownloads",
        "commerce",
        "cmp",
      ] as const) {
        const toggle = () =>
          act(async () =>
            container
              .querySelector<HTMLButtonElement>(
                `[data-tracker-plugin="${feature}"] [role="switch"]`,
              )!
              .click(),
          );
        await toggle();
        expect(current[feature], feature).toBe(false);
        await toggle();
        expect(current[feature], feature).toEqual(initial[feature]);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("reveals localized configuration under its own card, keeps other plugin off, and rejects unsafe edits", async () => {
    const copy = getMessages("en").siteSettings.plugins,
      edited = vi.fn();
    const initial: TrackerFeatureSettings = {
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      clipboard: { rules: [{ key: "snippet", type: "code" }] },
    };
    function Settings() {
      const [value, onChange] = useState(initial);
      return (
        <TrackerPlugins
          value={value}
          saved={initial}
          onChange={(next) => {
            edited(next);
            onChange(next);
          }}
          outbound={false}
          savedOutbound={false}
          onOutboundChange={() => {}}
          sampleRate={0}
          savedSampleRate={0}
          onSampleRateChange={() => {}}
          trackingStrength="strong"
          unavailable={false}
          locked={false}
          copy={copy}
        />
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <LayerManagerProvider>
            <Settings />
          </LayerManagerProvider>,
        ),
      );
      const formCard = container.querySelector(
          '[data-tracker-plugin="formInteraction"]',
        )!,
        copyCard = container.querySelector(
          '[data-tracker-plugin="clipboard"]',
        )!;
      const copyName = () =>
        copyCard.querySelector<HTMLInputElement>("[data-rule-row] input")
          ?.value;
      expect(formCard.querySelector("[data-rule-row]")).toBeNull();
      expect(copyName()).toBe("snippet");
      await settled(() =>
        expect(
          Number(
            copyCard
              .querySelector("[data-plugin-bytes]")
              ?.getAttribute("data-plugin-bytes"),
          ),
        ).toBeGreaterThan(0),
      );
      await act(async () => {
        (
          formCard.querySelector('[role="switch"]') as HTMLButtonElement
        ).click();
      });
      const add = Array.from(formCard.querySelectorAll("button")).find(
        (b) => b.textContent === copy.ruleFields.addForm,
      )!;
      await act(async () => add.click());
      const [name, selector] = Array.from(
        formCard.querySelectorAll<HTMLInputElement>("[data-rule-row] input"),
      );
      const edit = async (input: HTMLInputElement, text: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(input, text);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      await edit(name!, "signup");
      await edit(selector!, "body *");
      expect(selector!.getAttribute("aria-invalid")).toBe("true");
      expect(isTrackerFeatureSettings(edited.mock.lastCall![0])).toBe(false);
      await edit(selector!, "#signup");
      expect(selector!.getAttribute("aria-invalid")).toBe("false");
      expect(edited).toHaveBeenLastCalledWith({
        ...initial,
        formInteraction: {
          rules: [{ key: "signup", selector: "#signup" }],
        },
      });
      expect(copyName()).toBe("snippet");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

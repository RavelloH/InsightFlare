import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PluginSettings } from "@insightflare/sdk-config/plugin-settings";
import {
  activePlugins,
  pluginIssue,
  readPlugins,
} from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";
import type { SiteSettingsConfig } from "@/lib/site-settings";
import { pluginSettings } from "@/test/plugins";

import {
  type ConfigState,
  pluginsChange,
  readConfigState,
} from "./settings-draft";
import { TrackerPlugins } from "./tracker-plugins";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => (
    <div data-slot="auto-resizer">{children}</div>
  ),
}));
vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <select
      value={value}
      onChange={(event) => onValueChange(event.currentTarget.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const copy = getMessages("en").siteSettings.plugins;
const fields = copy.ruleFields;
let container: HTMLDivElement;
let root: Root;
let state: ConfigState;
let plugins: PluginSettings;
let discard: () => void;
/** The configuration in the editor, whether or not it is complete. */
let current: Partial<Record<TrackerFeature, unknown>>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function open(settings: Parameters<typeof pluginSettings>[0]) {
  await show(pluginSettings(settings));
}
async function show(stored: PluginSettings) {
  state = readConfigState({ plugins: stored } as SiteSettingsConfig);
  const initial = state.saved.plugins;
  function Settings() {
    const [value, onChange] = useState(initial);
    plugins = value;
    discard = () => onChange(initial);
    current = Object.fromEntries(
      Object.entries(value).map(([name, { config }]) => [name, config]),
    );
    return (
      <TrackerPlugins
        value={value}
        saved={initial}
        issues={state.pluginIssues}
        onChange={onChange}
        trackingStrength="strong"
        unavailable={false}
        locked={false}
        copy={copy}
      />
    );
  }
  await act(async () => root.render(<Settings />));
}
const switchedOn = (feature: TrackerFeature) => plugins[feature].enabled;
const savable = () =>
  pluginsChange({ ...state, draft: { ...state.draft, plugins } }).valid;
const card = (feature: string) =>
  container.querySelector<HTMLElement>(`[data-tracker-plugin="${feature}"]`)!;
const alertText = (feature: string) =>
  card(feature).querySelector('[role="alert"]')?.textContent;
/** The nth control carrying this label, in reading order. */
function control(feature: string, label: string, index = 0) {
  const match = Array.from(card(feature).querySelectorAll("label")).filter(
    (item) => item.textContent === label,
  )[index];
  expect(match, label).toBeDefined();
  return document.getElementById(match!.htmlFor)! as HTMLInputElement;
}
async function type(
  input: HTMLInputElement | HTMLTextAreaElement,
  text: string,
) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const click = (element: Element) =>
  act(async () => (element as HTMLElement).click());
const buttons = (feature: string, label: string) =>
  Array.from(card(feature).querySelectorAll("button")).filter(
    (item) =>
      item.textContent === label || item.getAttribute("aria-label") === label,
  );

describe("event rules", () => {
  it("builds a data layer event with each kind of property", async () => {
    await open({
      dataLayer: {
        maxPerMinute: 20,
        rules: [{ source: "sign_up", target: "signup_intent", fields: [] }],
      },
    });
    const feature = "dataLayer";
    await click(buttons(feature, fields.addProperty)[0]!);
    await type(control(feature, fields.propertyFrom), "email");
    expect(alertText(feature)).toBe(fields.privateProperty);
    await type(control(feature, fields.propertyFrom), "method");
    // The new name follows the original until it is changed.
    expect(control(feature, fields.propertyTo).value).toBe("method");
    await type(control(feature, fields.propertyTo), "channel");
    await type(control(feature, fields.propertyValues), "social，partner");
    expect(alertText(feature)).toBeUndefined();
    expect(current.dataLayer).toMatchObject({
      rules: [
        {
          fields: [
            {
              from: "method",
              to: "channel",
              type: "enum",
              values: ["social", "partner"],
            },
          ],
        },
      ],
    });
    const kind = card(feature).querySelector("select")!;
    await choose(kind, "count");
    await type(control(feature, fields.propertyMax), "0");
    expect(alertText(feature)).toBe(fields.invalid);
    await type(control(feature, fields.propertyMax), "12");
    expect(alertText(feature)).toBeUndefined();
    await choose(kind, "boolean");
    await type(control(feature, "Max records per minute (1–120)"), "90");
    expect(current.dataLayer).toEqual({
      maxPerMinute: 90,
      rules: [
        {
          source: "sign_up",
          target: "signup_intent",
          fields: [{ from: "method", to: "channel", type: "boolean" }],
        },
      ],
    });
    await choose(kind, "enum");
    expect(alertText(feature)).toBe(fields.invalid);
    await click(buttons(feature, fields.remove)[0]!);
    await click(buttons(feature, fields.addEvent)[0]!);
    await type(control(feature, fields.eventSource, 1), "signup_intent");
    await type(control(feature, fields.eventTarget, 1), "other");
    expect(alertText(feature)).toBe(fields.invalid);
  });

  it("keeps the browser event prefix and always-added properties", async () => {
    await open({
      customDom: {
        maxPerMinute: 20,
        rules: [
          {
            source: "if:analytics:bookmark",
            target: "bookmark",
            fields: [],
            fixed: { placement: "sidebar" },
          },
        ],
      },
    });
    const feature = "customDom";
    expect(control(feature, fields.domSource).value).toBe("bookmark");
    await type(control(feature, fields.domSource), "save");
    const fixed = control(feature, fields.fixed);
    expect(fixed.value).toBe("placement=sidebar");
    await type(fixed, "placement");
    expect(alertText(feature)).toBe(fields.invalid);
    await type(fixed, "placement=footer, pinned=true");
    expect(alertText(feature)).toBeUndefined();
    expect(current.customDom).toEqual({
      maxPerMinute: 20,
      rules: [
        {
          source: "if:analytics:save",
          target: "bookmark",
          fields: [],
          fixed: { placement: "footer", pinned: true },
        },
      ],
    });
    await type(fixed, "");
    expect(current.customDom).toMatchObject({
      rules: [{ source: "if:analytics:save", target: "bookmark", fields: [] }],
    });
    expect(JSON.stringify(current.customDom)).not.toContain("fixed");
    await click(buttons(feature, fields.remove)[0]!);
    expect(alertText(feature)).toBe(fields.empty);
  });

  it("points out a name another plugin already uses", async () => {
    const rule = { target: "bookmark", fields: [] };
    await open({
      dataLayer: { maxPerMinute: 20, rules: [{ ...rule, source: "saved" }] },
      customDom: {
        maxPerMinute: 20,
        rules: [{ ...rule, source: "if:analytics:x", target: "pin" }],
      },
    });
    await type(control("customDom", fields.eventTarget), "bookmark");
    expect(alertText("customDom")).toBe(fields.invalid);
    expect(savable()).toBe(false);
    await type(control("customDom", fields.eventTarget), "pin");
    expect(alertText("customDom")).toBeUndefined();
    expect(savable()).toBe(true);
  });
});

describe("shopping actions", () => {
  it("turns actions on with a name and accepts an optional currency", async () => {
    await open({
      commerce: {
        targets: { begin_checkout: "checkout" },
        itemKeys: [],
        categories: [],
        maxPerMinute: 20,
        quoteCurrency: false,
      },
    });
    const feature = "commerce";
    const names = fields.commerceActionNames;
    expect(card(feature).textContent).not.toContain(fields.itemHint);
    await click(control(feature, names.view_item));
    expect(card(feature).textContent).toContain(fields.itemHint);
    await type(control(feature, fields.itemKeys), "pro_plan");
    await type(control(feature, fields.categories), "plans, addons");
    expect(card(feature).textContent).not.toContain(fields.itemHint);
    await type(
      card(feature).querySelector<HTMLInputElement>(
        `[aria-label="${names.view_item}: ${fields.eventTarget}"]`,
      )!,
      "product_view",
    );
    await type(control(feature, fields.currency), "zz");
    expect(alertText(feature)).toBe(fields.invalid);
    await type(control(feature, fields.currency), "usd");
    await type(control(feature, "Max records per minute (1–120)"), "40");
    expect(alertText(feature)).toBeUndefined();
    expect(current.commerce).toEqual({
      targets: { begin_checkout: "checkout", view_item: "product_view" },
      itemKeys: ["pro_plan"],
      categories: ["plans", "addons"],
      maxPerMinute: 40,
      quoteCurrency: "USD",
    });
    await type(control(feature, fields.currency), "");
    expect(current.commerce).toMatchObject({ quoteCurrency: false });
    await click(control(feature, names.view_item));
    await click(control(feature, names.begin_checkout));
    expect(alertText(feature)).toBe(fields.emptyActions);
  });
});

describe("plugins that need no setup", () => {
  const toggle = (feature: string) =>
    click(card(feature).querySelector(`#tracker-plugin-${feature}`)!);

  it("only accepts simple selectors and whole numbers in range", async () => {
    await open({
      elementImpression: { selectors: [], threshold: 75, minVisibleMs: 2000 },
    });
    const feature = "elementImpression";
    const labels = copy.pluginFields;
    const selectors = control(feature, labels.impressionSelectors);
    await type(selectors, "a b");
    expect(alertText(feature)).toBe(labels.invalid);
    expect(selectors.getAttribute("aria-invalid")).toBe("true");
    expect(savable()).toBe(false);
    await type(selectors, ".pro, #plans");
    expect(selectors.getAttribute("aria-invalid")).toBe("false");
    const threshold = control(feature, labels.threshold);
    await type(threshold, "");
    expect(threshold.getAttribute("aria-invalid")).toBe("true");
    expect(alertText(feature)).toBe(labels.invalid);
    await type(threshold, "60");
    expect(alertText(feature)).toBeUndefined();
    expect(current.elementImpression).toEqual({
      selectors: [".pro", "#plans"],
      threshold: 60,
      minVisibleMs: 2000,
    });
  });

  it("chooses channels and spells file types the way links do", async () => {
    await open({
      contactLinks: { channels: ["email", "sms"] },
      fileDownloads: { extensions: ["pdf"], excludePaths: [] },
    });
    const labels = copy.pluginFields;
    await click(control("contactLinks", labels.options.sms));
    await click(control("contactLinks", labels.options.other));
    await click(control("contactLinks", labels.options.phone));
    expect(current.contactLinks).toEqual({
      channels: ["email", "phone", "other"],
    });
    await type(control("fileDownloads", labels.extensions), ".PDF, Zip");
    expect(alertText("fileDownloads")).toBeUndefined();
    expect(current.fileDownloads).toEqual({
      extensions: ["pdf", "zip"],
      excludePaths: [],
    });
  });

  it("says which form fields and interruptions to leave out", async () => {
    await open({});
    const labels = copy.pluginFields;
    for (const feature of ["formField", "networkConnectivity"] as const) {
      await toggle(feature);
      expect(alertText(feature)).toBeUndefined();
    }
    await type(control("formField", labels.excludeFields), "topic, a b");
    await type(control("networkConnectivity", labels.minOfflineMs), "-1");
    for (const feature of ["formField", "networkConnectivity"])
      expect(alertText(feature)).toBe(labels.invalid);
    await type(control("formField", labels.excludeFields), "topic, items[]");
    await type(control("networkConnectivity", labels.minOfflineMs), "0");
    expect(savable()).toBe(true);
    expect(current.formField).toEqual({ excludeFields: ["topic", "items[]"] });
    expect(current.networkConnectivity).toEqual({ minOfflineMs: 0 });
  });

  it("collects searches without setup and adjusts what is recorded", async () => {
    await open({});
    const feature = "siteSearch";
    const labels = copy.pluginFields;
    await toggle(feature);
    expect(alertText(feature)).toBeUndefined();
    expect(savable()).toBe(true);
    expect(current.siteSearch).toEqual(DEFAULT_SITE_SEARCH);
    await type(control(feature, labels.searchParams), "wd, q");
    await type(control(feature, labels.excludePaths), "admin");
    expect(alertText(feature)).toBe(labels.invalid);
    expect(savable()).toBe(false);
    await type(control(feature, labels.excludePaths), "/admin/, /internal");
    expect(alertText(feature)).toBeUndefined();
    await click(control(feature, labels.recordQuery));
    await click(control(feature, labels.instantSearch));
    const configured = {
      params: ["wd", "q"],
      recordQuery: false,
      instant: false,
      excludePaths: ["/admin/", "/internal"],
    };
    expect(current.siteSearch).toEqual(configured);
    // Its settings stay while it is off.
    await toggle(feature);
    expect(switchedOn(feature)).toBe(false);
    expect(current.siteSearch).toEqual(configured);
  });
});

describe("plugin switches", () => {
  it("shows the saved list again after discarding changes", async () => {
    await open({ notFound: { paths: ["/404"] } });
    const paths = () =>
      control("notFound", copy.pluginFields.notFoundPaths) as HTMLInputElement;
    await type(paths(), "/404, , /lost,");
    // What was typed stays while typing.
    expect(paths().value).toBe("/404, , /lost,");
    expect(current.notFound).toEqual({ paths: ["/404", "/lost"] });
    await act(async () => discard());
    expect(paths().value).toBe("/404");
  });

  it("does not offer settings it cannot read, and starts damaged ones over", async () => {
    await show(
      readPlugins({
        ...pluginSettings(),
        siteSearch: { version: 9, enabled: true, config: { mode: "new" } },
        cmp: { version: 1, enabled: true, config: { provider: "tcf" } },
      }),
    );
    expect(card("siteSearch").textContent).toContain(copy.status.unsupported);
    expect(
      card("siteSearch").querySelector<HTMLButtonElement>(
        "#tracker-plugin-siteSearch",
      )!.disabled,
    ).toBe(true);
    expect(switchedOn("cmp")).toBe(false);
    expect(card("cmp").textContent).toContain(copy.status.invalid);
    await click(card("cmp").querySelector("#tracker-plugin-cmp")!);
    expect(
      pluginsChange({ ...state, draft: { ...state.draft, plugins } }),
    ).toMatchObject({
      valid: true,
      config: {
        plugins: {
          cmp: {
            version: 1,
            enabled: true,
            config: pluginSettings().cmp.config,
          },
        },
      },
    });
  });

  it("keeps the resizer mounted so never-configured plugins open smoothly", async () => {
    await open({});
    expect(switchedOn("webMcp")).toBe(false);
    const resizer = () =>
      card("webMcp").querySelector(':scope > [data-slot="auto-resizer"]');
    const closed = resizer();
    expect(closed).not.toBeNull();
    expect(closed!.textContent).toBe("");
    await click(card("webMcp").querySelector("#tracker-plugin-webMcp")!);
    expect(resizer()).toBe(closed);
    expect(closed!.textContent).not.toBe("");
  });

  it("uses the shared switch for every on/off option", async () => {
    await open({ formInteraction: true });
    expect(
      container.querySelector('input[type="checkbox"]:not([aria-hidden])'),
    ).toBeNull();
    for (const feature of [
      "uiInteraction",
      "clipboard",
      "customDom",
      "dataLayer",
      "commerce",
      "fileSelection",
    ])
      if (!card(feature).querySelector('[data-state="checked"]'))
        await click(card(feature).querySelector(`#tracker-plugin-${feature}`)!);
    for (const feature of [
      "uiInteraction",
      "customDom",
      "dataLayer",
      "commerce",
    ])
      expect(alertText(feature)).toBeUndefined();
    const before = JSON.stringify(current);
    for (const feature of ["uiInteraction", "clipboard", "fileSelection"]) {
      const option =
        card(feature).querySelectorAll<HTMLElement>('[role="switch"]')[1]!;
      const state = option.getAttribute("aria-checked");
      await click(option);
      expect(option.getAttribute("aria-checked")).not.toBe(state);
    }
    expect(JSON.stringify(current)).not.toBe(before);
  });
});

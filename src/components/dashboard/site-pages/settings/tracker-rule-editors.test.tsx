import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PluginSettings } from "@insightflare/sdk-config/plugin-settings";
import {
  activePlugins,
  pluginIssue,
  readPlugins,
} from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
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

describe("in-page navigation", () => {
  it("edits sections, selectors and options without raw JSON", async () => {
    await open({
      anchorNavigation: {
        markers: [{ key: "intro" }],
        allowApp: false,
        maxPerMinute: 20,
      },
    });
    const feature = "anchorNavigation";
    expect(card(feature).querySelector("textarea")).toBeNull();
    await click(buttons(feature, fields.addSection)[0]!);
    expect(alertText(feature)).toBe(fields.invalid);
    await type(control(feature, fields.sectionName, 1), "pricing");
    expect(alertText(feature)).toBeUndefined();
    await type(control(feature, fields.selector, 1), "a > b");
    expect(alertText(feature)).toBe(fields.invalidSelector);
    await type(control(feature, fields.selector, 1), ".toc-link");
    await click(control(feature, fields.allowApp));
    await type(control(feature, "Max records per minute (1–60)"), "30");
    expect(current.anchorNavigation).toEqual({
      markers: [{ key: "intro" }, { key: "pricing", selector: ".toc-link" }],
      allowApp: true,
      maxPerMinute: 30,
    });
    await type(control(feature, fields.selector, 1), "");
    await click(buttons(feature, fields.remove)[0]!);
    expect(current.anchorNavigation).toMatchObject({
      markers: [{ key: "pricing" }],
    });
    expect(control(feature, fields.sectionName).value).toBe("pricing");
    await click(buttons(feature, fields.remove)[0]!);
    expect(alertText(feature)).toBe(fields.empty);
    expect(savable()).toBe(false);
  });
});

describe("component interactions", () => {
  it("requires option names once selecting an option is tracked", async () => {
    await open({
      uiInteraction: {
        components: [
          {
            key: "faq",
            type: "accordion",
            actions: ["expand"],
            options: [],
            maxPerMinute: 20,
          },
        ],
      },
    });
    const feature = "uiInteraction";
    await choose(card(feature).querySelector("select")!, "tab");
    await click(control(feature, fields.actionNames.select));
    await click(control(feature, fields.actionNames.expand));
    expect(alertText(feature)).toBe(fields.invalid);
    const options = control(feature, fields.options);
    await type(options, "monthly, yearly,");
    expect(options.value).toBe("monthly, yearly,");
    await type(control(feature, fields.componentName), "billing");
    await type(control(feature, "Max records per minute (1–60)"), "5");
    expect(alertText(feature)).toBeUndefined();
    expect(current.uiInteraction).toEqual({
      components: [
        {
          key: "billing",
          type: "tab",
          actions: ["select"],
          options: ["monthly", "yearly"],
          maxPerMinute: 5,
        },
      ],
    });
    await click(buttons(feature, fields.addComponent)[0]!);
    expect(alertText(feature)).toBe(fields.invalid);
    await click(buttons(feature, fields.remove)[0]!);
    await click(buttons(feature, fields.remove)[0]!);
    expect(alertText(feature)).toBe(fields.empty);
  });
});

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

describe("lists of forms, fields and elements", () => {
  const toggle = (feature: string) =>
    click(card(feature).querySelector(`#tracker-plugin-${feature}`)!);
  const selects = (feature: string) =>
    Array.from(card(feature).querySelectorAll("select"));

  it("starts empty, says so, and adds forms with an optional type", async () => {
    await open({});
    const feature = "formInteraction";
    await toggle(feature);
    expect(card(feature).textContent).toContain(fields.notCollecting);
    expect(savable()).toBe(true);
    await click(buttons(feature, fields.addForm)[0]!);
    expect(alertText(feature)).toBe(fields.invalidLower);
    await type(control(feature, fields.formName), "signup");
    await choose(selects(feature)[0]!, "signup");
    await type(control(feature, fields.elementSelector), "form > a");
    expect(alertText(feature)).toBe(fields.invalidClassOrId);
    await type(control(feature, fields.elementSelector), "#signup");
    expect(alertText(feature)).toBeUndefined();
    expect(current.formInteraction).toEqual({
      rules: [{ key: "signup", type: "signup", selector: "#signup" }],
    });
    await type(control(feature, fields.elementSelector), "");
    await choose(selects(feature)[0]!, "none");
    expect(current.formInteraction).toEqual({ rules: [{ key: "signup" }] });
    const triggers = copy.bindingTriggerOptions;
    await click(control(feature, triggers.input));
    await click(control(feature, triggers.change));
    expect(alertText(feature)).toBe(fields.emptyTriggers);
    expect(savable()).toBe(false);
    await click(control(feature, triggers.focus));
    expect(alertText(feature)).toBeUndefined();
  });

  it("offers copy types for copy areas", async () => {
    await open({ clipboard: { rules: [{ key: "snippet", type: "code" }] } });
    expect(selects("clipboard")[0]!.value).toBe("code");
    await click(buttons("clipboard", fields.addArea)[0]!);
    await type(control("clipboard", fields.areaName, 1), "snippet");
    expect(alertText("clipboard")).toBe(fields.invalidLower);
    await type(control("clipboard", fields.areaName, 1), "coupon");
    expect(alertText("clipboard")).toBeUndefined();
  });

  it("adds form fields and carries the form name over", async () => {
    await open({
      formField: {
        rules: [{ formKey: "contact", key: "topic", type: "select" }],
      },
    });
    const feature = "formField";
    await click(buttons(feature, fields.addFormField)[0]!);
    expect(control(feature, fields.formName, 1).value).toBe("contact");
    await type(control(feature, fields.fieldName, 1), "details");
    await choose(selects(feature)[1]!, "textarea");
    await click(control(feature, fields.recordValid, 1));
    await click(control(feature, fields.recordValid, 0));
    await click(control(feature, fields.recordValid, 0));
    await type(control(feature, fields.formName, 0), "Contact");
    expect(alertText(feature)).toBe(fields.invalidLower);
    await type(control(feature, fields.formName, 0), "contact");
    expect(alertText(feature)).toBeUndefined();
    expect(current.formField).toEqual({
      rules: [
        { formKey: "contact", key: "topic", type: "select" },
        { formKey: "contact", key: "details", type: "textarea", valid: true },
      ],
    });
  });

  it("describes upload fields with switches", async () => {
    await open({ fileSelection: { rules: [] } });
    const feature = "fileSelection";
    await click(buttons(feature, fields.addUpload)[0]!);
    expect(alertText(feature)).toBe(fields.invalidLower);
    await type(control(feature, fields.uploadName), "attachment");
    await type(control(feature, fields.linkedForm), "contact");
    await click(control(feature, fields.drop));
    await click(control(feature, fields.sizeBucket));
    expect(current.fileSelection).toEqual({
      rules: [
        { key: "attachment", formKey: "contact", drop: true, sizeBucket: true },
      ],
    });
    await click(control(feature, fields.drop));
    await type(control(feature, fields.linkedForm), "");
    expect(current.fileSelection).toEqual({
      rules: [{ key: "attachment", sizeBucket: true }],
    });
  });

  it("edits elements without losing the impression thresholds", async () => {
    await open({
      elementClick: { markers: [] },
      elementImpression: {
        markers: [{ key: "banner" }],
        threshold: 75,
        minVisibleMs: 2000,
        maxObserved: 10,
      },
    });
    await click(buttons("elementClick", fields.addElement)[0]!);
    expect(alertText("elementClick")).toBe(fields.invalid);
    await type(control("elementClick", fields.elementName), "pro_cta");
    await type(control("elementClick", fields.elementGroup), "plans");
    await type(control("elementClick", fields.elementSelector), "a b");
    expect(alertText("elementClick")).toBe(fields.invalidSelector);
    await type(control("elementClick", fields.elementSelector), ".pro");
    expect(current.elementClick).toEqual({
      markers: [{ key: "pro_cta", group: "plans", selector: ".pro" }],
    });
    await type(control("elementClick", fields.elementGroup), "");
    expect(current.elementClick).toEqual({
      markers: [{ key: "pro_cta", selector: ".pro" }],
    });
    await type(control("elementImpression", fields.elementName), "hero");
    expect(current.elementImpression).toEqual({
      markers: [{ key: "hero" }],
      threshold: 75,
      minVisibleMs: 2000,
      maxObserved: 10,
    });
  });

  it("sets up site search pages and terms", async () => {
    await open({});
    const feature = "siteSearch";
    const labels = copy.siteSearchFields;
    await toggle(feature);
    expect(card(feature).textContent).toContain(fields.notCollecting);
    await type(control(feature, labels.searchKeys), "docs");
    await click(buttons(feature, fields.addPage)[0]!);
    await type(control(feature, fields.pagePath), "/search");
    expect(alertText(feature)).toBe(fields.invalidSearch);
    await type(control(feature, fields.queryKeys), "q, query");
    expect(alertText(feature)).toBeUndefined();
    const [mode, box] = selects(feature);
    await choose(box!, "box:docs");
    // Renaming the search box keeps the page linked to it.
    await type(control(feature, labels.searchKeys), "help");
    await click(buttons(feature, fields.addTerm)[0]!);
    const term = control(feature, fields.searchTerm);
    await type(term, "dark ");
    expect(term.value).toBe("dark ");
    await type(term, "dark mode");
    await type(control(feature, fields.eventTarget), "dark mode");
    expect(alertText(feature)).toBe(fields.invalidSearch);
    await type(control(feature, fields.eventTarget), "dark_mode");
    expect(alertText(feature)).toBeUndefined();
    expect(current.siteSearch).toEqual({
      searchKeys: ["help"],
      routes: [
        {
          path: "/search",
          mode: "url",
          queryKeys: ["q", "query"],
          searchKey: "help",
        },
      ],
      terms: [{ term: "dark mode", alias: "dark_mode" }],
    });
    await type(control(feature, labels.searchKeys), "");
    expect(box!.value).toBe("box:help");
    expect(alertText(feature)).toBe(fields.invalidSearch);
    await choose(box!, "none");
    await choose(mode!, "app");
    expect(card(feature).textContent).not.toContain(fields.queryKeys);
    expect(current.siteSearch).toMatchObject({
      routes: [{ path: "/search", mode: "app", queryKeys: [] }],
    });
    const configured = current.siteSearch;
    await toggle(feature);
    expect(switchedOn(feature)).toBe(false);
    // Its settings stay while it is off.
    expect(current.siteSearch).toEqual(configured);
    await toggle(feature);
    expect(current.siteSearch).toEqual(configured);
  });
});

describe("plugin switches", () => {
  it("shows the saved list again after discarding changes", async () => {
    await open({ notFound: { configuredPaths: ["/404"] } });
    const paths = () => card("notFound").querySelector("textarea")!;
    await type(paths(), "/404\n\n/lost\n");
    // Blank lines stay while typing.
    expect(paths().value).toBe("/404\n\n/lost\n");
    expect(current.notFound).toEqual({ configuredPaths: ["/404", "/lost"] });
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
    await open({
      anchorNavigation: false,
      formInteraction: { rules: [{ key: "signup", type: "signup" }] },
    });
    expect(
      container.querySelector('input[type="checkbox"]:not([aria-hidden])'),
    ).toBeNull();
    for (const feature of [
      "anchorNavigation",
      "uiInteraction",
      "customDom",
      "dataLayer",
      "commerce",
      "printTracking",
      "networkConnectivity",
      "engagement",
    ])
      if (!card(feature).querySelector('[data-state="checked"]'))
        await click(card(feature).querySelector(`#tracker-plugin-${feature}`)!);
    for (const feature of [
      "anchorNavigation",
      "uiInteraction",
      "customDom",
      "dataLayer",
      "commerce",
    ])
      expect(alertText(feature)).toBeUndefined();
    const form = copy.bindingTriggerOptions;
    await click(control("formInteraction", form.focus));
    await click(control("formInteraction", form.input));
    expect(current.formInteraction).toMatchObject({
      startOn: ["change", "focus"],
    });
    const before = JSON.stringify(current);
    for (const feature of ["printTracking", "networkConnectivity"]) {
      const option =
        card(feature).querySelectorAll<HTMLElement>('[role="switch"]')[1]!;
      const state = option.getAttribute("aria-checked");
      await click(option);
      expect(option.getAttribute("aria-checked")).not.toBe(state);
    }
    for (const option of Array.from(
      card("engagement").querySelectorAll<HTMLElement>('[role="switch"]'),
    ).slice(1)) {
      const state = option.getAttribute("aria-checked");
      await click(option);
      expect(option.getAttribute("aria-checked")).not.toBe(state);
      await click(option);
      expect(option.getAttribute("aria-checked")).toBe(state);
    }
    expect(JSON.stringify(current)).not.toBe(before);
  });
});

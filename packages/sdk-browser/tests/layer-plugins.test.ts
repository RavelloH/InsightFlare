import {
  DEFAULT_COMMERCE,
  DEFAULT_DATA_LAYER,
} from "@insightflare/sdk-config/layer-plugins";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { load, type LoadOptions } from "./harness";

const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
});

function visit(
  plugins: Partial<RuntimeConfig>,
  layer?: unknown[],
  options: LoadOptions = {},
) {
  const page = load(
    ["pageview", "spa", ...Object.keys(plugins)] as TrackerFeature[],
    {
      ...options,
      config: plugins,
      before(win) {
        if (layer) (win as any).dataLayer = layer;
      },
    },
  );
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;

const push = (page: Page, ...items: unknown[]) =>
  (page.win as any).dataLayer.push(...items);
/** gtag() pushes its arguments object as it is. */
const gtag = (page: Page, ...args: unknown[]) =>
  push(page, Object.assign({ length: args.length }, args));
const events = async (page: Page) =>
  (await page.records()).filter((row) => row.kind === "event");
const data = async (page: Page) =>
  (await events(page)).map((row) => [row.name, row.properties]);
const names = async (page: Page) => (await events(page)).map((row) => row.name);

const auto = { dataLayer: DEFAULT_DATA_LAYER };

describe("the data layer", () => {
  it("forwards harmless fields of what was and is pushed", async () => {
    const page = visit(auto, [{ event: "early", plan: "pro", userId: "u-1" }]);
    expect(
      push(page, { event: "view", depth: 3, ok: true, note: "Hello world" }),
    ).toBe(2);
    gtag(page, "js", new Date());
    gtag(page, "event", "sign_up", {
      method: "Google",
      email: "a@b.co",
      send_to: "G-1",
    });
    push(page, { event: "gtm.js" }, { ecommerce: null }, "text", null);
    expect(await data(page)).toEqual([
      ["early", { plan: "pro" }],
      ["view", { depth: 3, ok: true }],
      ["sign_up", { method: "Google" }],
    ]);
    expect((await events(page))[0]).toMatchObject({
      bridge: "dataLayer",
      identity: { kind: "visit" },
    });
    expect((page.win as any).dataLayer).toHaveLength(8);
  });

  it("finds an array that the page creates or replaces later", async () => {
    const page = visit(auto, undefined, { readyState: "loading" });
    expect((page.win as any).dataLayer).toBeUndefined();
    (page.win as any).dataLayer = [{ event: "first" }];
    page.domReady();
    (page.win as any).dataLayer = [{ event: "second" }];
    page.win.dispatchEvent(new page.win.Event("load"));
    push(page, { event: "third" });
    expect(await names(page)).toEqual(["first", "second", "third"]);
  });

  it("leaves out excluded events, and stops at too many different ones", async () => {
    const page = visit({
      dataLayer: { ...DEFAULT_DATA_LAYER, excludeEvents: ["heartbeat"] },
    });
    push(page, { event: "heartbeat" });
    for (let i = 0; i < 30; i++) push(page, { event: `product ${i}` });
    push(page, { event: "product 0" });
    const sent = await names(page);
    expect(sent).toHaveLength(21);
    expect(sent.at(-1)).toBe("product 0");
  });

  it("records only listed events and properties with rules", async () => {
    const page = visit({
      dataLayer: {
        ...DEFAULT_DATA_LAYER,
        mode: "mapped",
        rules: [
          {
            source: "sign up",
            target: "signup",
            fields: [
              { from: "plan.name", to: "plan", type: "enum", values: ["pro"] },
              { from: "note", to: "note", type: "string" },
            ],
          },
        ],
      },
    });
    push(page, { event: "other", plan: "pro" });
    push(page, {
      event: "sign up",
      plan: { name: "pro", price: 5 },
      note: "Mail a@b.co",
    });
    push(page, { event: "sign up", plan: { name: "secret" } });
    const rows = await data(page);
    expect(rows).toEqual([
      ["signup", expect.objectContaining({ plan: "pro" })],
      ["signup", {}],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/a@b\.co|secret|price/);
  });

  it("says in the console what it left out", () => {
    const lines: string[] = [];
    const spies = (["log", "debug", "info"] as const).map((method) =>
      vi
        .spyOn(console, method)
        .mockImplementation((...args) => void lines.push(JSON.stringify(args))),
    );
    const page = load(["pageview", "debug", "dataLayer"]);
    open.push(page);
    page.api().debug(true);
    push(page, { event: "view", email: "a@b.co", plan: "pro" });
    for (const spy of spies) spy.mockRestore();
    expect(lines.join()).toContain("view: left out email");
    expect(lines.join()).not.toContain("a@b.co");
  });

  it("does not disturb the page, whatever it pushes", async () => {
    const page = visit(auto);
    const broken = {
      event: "view",
      get plan() {
        throw Error("page");
      },
    };
    expect(() => push(page, broken)).not.toThrow();
    push(page, { event: "after" });
    expect(await names(page)).toEqual(["after"]);
  });

  it("does not make up for what happened without consent", async () => {
    const page = visit(auto, [], { options: { mode: "active" } });
    page.api().setMode("disabled");
    push(page, { event: "denied" });
    page.api().setMode("active");
    push(page, { event: "after" });
    expect(await names(page)).toEqual(["after"]);
  });

  it("discards buffered dataLayer and commerce items when the initial route is excluded", async () => {
    vi.useFakeTimers();
    try {
      const page = load(["pageview", "spa", "dataLayer", "commerce"], {
        url: "https://example.com/secret",
        readyState: "loading",
        config: {
          allowPageUrlHook: true,
          dataLayer: DEFAULT_DATA_LAYER,
          commerce: DEFAULT_COMMERCE,
        },
        options: {
          transformUrl: (url: URL) =>
            url.pathname === "/secret" ? null : url.pathname,
        },
        before(win) {
          (win as any).dataLayer = [
            { event: "secret_view", plan: "pro" },
            {
              event: "purchase",
              ecommerce: {
                value: 19.99,
                currency: "USD",
                items: [{ item_id: "SKU-SECRET" }],
              },
            },
          ];
        },
      });
      open.push(page);

      push(page, { event: "secret_before_dcl" });
      page.domReady();
      expect(await page.records()).toEqual([]);

      push(page, { event: "secret_after_skip" });
      expect(await page.records()).toEqual([]);

      page.win.history.pushState({}, "", "/public");
      vi.advanceTimersByTime(300);

      const records = await page.records();
      expect(records.map((row) => [row.kind, row.context.pathname])).toEqual([
        ["pageview", "/public"],
      ]);
      expect(await events(page)).toEqual([]);

      push(page, { event: "public_view" });
      expect(await names(page)).toEqual(["public_view"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears buffered early items when disabled before the initial pageview", async () => {
    const page = visit(
      { ...auto, commerce: DEFAULT_COMMERCE },
      [
        { event: "early_view", plan: "pro" },
        {
          event: "purchase",
          ecommerce: {
            value: 10,
            currency: "USD",
            items: [{ item_id: "SKU-EARLY" }],
          },
        },
      ],
      { readyState: "loading" },
    );

    page.api().setMode("disabled");
    page.domReady();
    page.api().setMode("active");

    expect(await events(page)).toEqual([]);
    push(page, { event: "after_reenable" });
    expect(await names(page)).toEqual(["after_reenable"]);
  });

  it("discards buffered dataLayer and commerce items when the initial route is vetoed by beforeSend", async () => {
    vi.useFakeTimers();
    try {
      const page = load(["pageview", "spa", "dataLayer", "commerce"], {
        url: "https://example.com/secret",
        readyState: "loading",
        config: {
          dataLayer: DEFAULT_DATA_LAYER,
          commerce: DEFAULT_COMMERCE,
        },
        options: {
          beforeSend(record) {
            if (
              record.kind === "pageview" &&
              record.context.pathname === "/secret"
            )
              return null;
            return record;
          },
        },
        before(win) {
          (win as any).dataLayer = [
            { event: "secret_view", plan: "pro" },
            {
              event: "purchase",
              ecommerce: {
                value: 19.99,
                currency: "USD",
                items: [{ item_id: "SKU-SECRET" }],
              },
            },
          ];
        },
      });
      open.push(page);

      push(page, { event: "secret_before_dcl" });
      page.domReady();
      expect(await page.records()).toEqual([]);

      page.win.history.pushState({}, "", "/public");
      vi.advanceTimersByTime(300);

      const records = await page.records();
      expect(records.map((row) => [row.kind, row.context.pathname])).toEqual([
        ["pageview", "/public"],
      ]);
      expect(await events(page)).toEqual([]);

      push(page, { event: "public_view" });
      expect(await names(page)).toEqual(["public_view"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shop events", () => {
  const purchase = {
    event: "purchase",
    ecommerce: {
      transaction_id: "T-9",
      value: "49.90",
      currency: "usd",
      coupon: "X",
      items: [
        {
          item_id: "SKU-1",
          item_name: "T-shirt",
          item_category: "Apparel",
          price: 24.95,
          quantity: 2,
        },
      ],
    },
  };
  const shirt = { id: "SKU-1", name: "T-shirt", category: "Apparel" };

  it("reads GA4 events without anything about the order", async () => {
    const page = visit({ commerce: DEFAULT_COMMERCE });
    push(page, purchase);
    gtag(page, "event", "add_to_cart", {
      value: 5,
      currency: "EUR",
      items: [{ item_id: 7 }],
    });
    push(page, { event: "view" });
    expect(await data(page)).toEqual([
      [
        "purchase",
        {
          itemCount: 2,
          value: 49.9,
          currency: "USD",
          items: [{ ...shirt, price: 24.95, quantity: 2 }],
        },
      ],
      [
        "add_to_cart",
        { itemCount: 1, value: 5, currency: "EUR", items: [{ id: "7" }] },
      ],
    ]);
    expect((await events(page))[0].bridge).toBe("commerce");
  });

  it("can leave out amounts, and has priority over the data layer plugin", async () => {
    const page = visit({
      ...auto,
      commerce: { ...DEFAULT_COMMERCE, recordValue: false },
    });
    push(page, purchase, { event: "view" });
    const rows = await events(page);
    expect(rows.map((row) => [row.bridge, row.name, row.properties])).toEqual([
      [
        "commerce",
        "purchase",
        { itemCount: 2, items: [{ ...shirt, quantity: 2 }] },
      ],
      ["dataLayer", "view", {}],
    ]);
  });

  it("can be reported without a data layer", async () => {
    const page = visit({ commerce: DEFAULT_COMMERCE });
    const { reportCommerce } = page.api();
    expect(reportCommerce("view_item", { items: [{ id: "a" }] })).toBe(true);
    expect(reportCommerce("@purchase", {})).toBe(false);
    expect(reportCommerce("purchase")).toBe(false);
    expect(await data(page)).toEqual([
      ["view_item", { itemCount: 1, items: [{ id: "a" }] }],
    ]);
  });
});

describe("custom DOM events", () => {
  const customDom: RuntimeConfig["customDom"] = {
    rules: [
      {
        source: "if:analytics:bookmark",
        target: "Bookmark added",
        fields: [{ from: "article.topic", to: "topic", type: "string" }],
        fixed: { area: "docs", beta: true },
      },
    ],
  };
  const announce = (page: Page, detail: unknown, name = "bookmark") =>
    page.win.dispatchEvent(
      new page.win.CustomEvent("if:analytics:" + name, { detail }),
    );

  it("records listed events with listed and fixed properties", async () => {
    const page = visit({ customDom });
    announce(page, { article: { topic: "News" }, email: "a@b.co" });
    announce(page, null);
    announce(page, {}, "other");
    page.win.dispatchEvent(new page.win.Event("if:analytics:bookmark"));
    expect(await data(page)).toEqual([
      ["Bookmark added", { topic: "News", area: "docs", beta: true }],
      ["Bookmark added", { area: "docs", beta: true }],
    ]);
    expect((await events(page))[0]).toMatchObject({
      bridge: "customDom",
      identity: { kind: "visit" },
    });
  });

  it("survives data that cannot be read", async () => {
    const page = visit({ customDom });
    announce(page, {
      get article() {
        throw Error("page");
      },
    });
    expect(await events(page)).toEqual([]);
  });
});

it("lets beforeSend stop forwarded events, but not fill them", async () => {
  const sent = async (edit: (record: any) => unknown) => {
    const page = visit(auto, undefined, {
      options: {
        beforeSend: (record: any) =>
          record.kind === "event" ? edit(record) : record,
      },
    });
    push(page, { event: "view" });
    return (await events(page)).length;
  };
  expect(await sent((record) => record)).toBe(1);
  expect(await sent(() => null)).toBe(0);
  expect(
    await sent((record) => ({ ...record, properties: { email: "a@b.co" } })),
  ).toBe(0);
});

it("ships nothing of these plugins to other sites", () => {
  const { code } = visit({});
  expect(code).not.toMatch(/dataLayer|reportCommerce|add_to_cart|ecommerce/);
});

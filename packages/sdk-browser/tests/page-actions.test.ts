import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushMicrotasks, load, type LoadOptions } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
const open: ReturnType<typeof visit>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});

function visit(
  features: TrackerFeature[],
  html = "",
  options: LoadOptions = {},
) {
  let now = 5000;
  const page = load(features, { monotonicNow: () => now, ...options });
  page.doc.body.innerHTML = html;
  const all = {
    ...page,
    wait(ms: number) {
      now += ms;
      vi.advanceTimersByTime(ms);
    },
    fire(target: string | object, type: string, isTrusted = true) {
      const event = new page.win.Event(type, {
        bubbles: true,
        composed: true,
      });
      Object.defineProperty(event, "isTrusted", { value: isTrusted });
      const element =
        typeof target == "string" ? page.doc.querySelector(target)! : target;
      (element as HTMLElement).dispatchEvent(event as never);
    },
    named: async (name: string) =>
      (await page.records())
        .filter((row) => row.name === name)
        .map((row) => row.properties),
  };
  open.push(all);
  return all;
}

describe("components that change", () => {
  /** Let the visitor click something, and the page answer. */
  async function act(
    page: ReturnType<typeof visit>,
    selector: string,
    change: () => void,
    delay = 0,
  ) {
    page.fire(selector, "click");
    page.wait(delay);
    change();
    await flushMicrotasks();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const set = (page: ReturnType<typeof visit>, values: object) => () => {
    for (const [selector, [name, value]] of Object.entries(values)) {
      const element = page.doc.querySelector(selector)!;
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
    }
  };

  it("recognizes accordions, tabs, dialogs and menus", async () => {
    const page = visit(
      ["uiInteraction"],
      `<details id="faq"><summary>How to pay?</summary>Card</details>
       <h3><button name="more" aria-expanded="false">More</button></h3>
       <button id="nav" aria-expanded="true">Menu</button>
       <button id="user" aria-haspopup="menu" aria-expanded="false">Me</button>
       <i role="tab" id="t1" aria-selected="true">One</i>
       <i role="tab" id="t2" aria-selected="false">Two</i>
       <dialog id="offer" aria-labelledby="title"><h2 id="title">Offer</h2>Text</dialog>`,
    );
    const click = (selector: string, values: object) =>
      act(page, selector, set(page, values));
    await click("summary", { details: ["open", ""] });
    await click("h3 button", { "h3 button": ["aria-expanded", "true"] });
    await click("#nav", { "#nav": ["aria-expanded", "false"] });
    await click("#user", { "#user": ["aria-expanded", "true"] });
    await click("#t2", {
      "#t1": ["aria-selected", "false"],
      "#t2": ["aria-selected", "true"],
    });
    await click("#nav", { dialog: ["open", ""] });
    expect(await page.named("#ui_interaction")).toEqual([
      { name: "faq", type: "accordion", action: "expand", text: "How to pay?" },
      { name: "more", type: "accordion", action: "expand", text: "More" },
      { name: "nav", type: "other", action: "collapse", text: "Menu" },
      { name: "user", type: "dropdown", action: "open", text: "Me" },
      { name: "t2", type: "tab", action: "select", text: "Two" },
      { name: "offer", type: "dialog", action: "open", text: "Offer" },
    ]);
  });

  it("records one change per action, the one that opens something", async () => {
    const page = visit(
      ["uiInteraction"],
      '<dt><button id="a" aria-expanded="true">A</button></dt><dt><button id="b" aria-expanded="false">B</button></dt>',
      { config: { uiInteraction: { recordText: false } } },
    );
    const shown = (selector: string, on: boolean) =>
      set(page, { [selector]: ["aria-expanded", String(on)] });
    await act(page, "#b", () => {
      shown("#a", false)();
      shown("#b", true)();
    });
    await act(page, "#a", () => {
      shown("#a", true)();
      shown("#a", false)();
    });
    await act(page, "#b", shown("#b", false));
    expect(await page.named("#ui_interaction")).toEqual([
      { name: "b", type: "accordion", action: "expand" },
      { name: "b", type: "accordion", action: "collapse" },
    ]);
  });

  it("ignores changes nobody asked for", async () => {
    const page = visit(
      ["uiInteraction"],
      '<details><summary>A</summary></details><input role="combobox" aria-expanded="false"><p data-insightflare-ignore><button aria-expanded="false"></button></p>',
    );
    set(page, { details: ["open", ""] })();
    await new Promise((resolve) => setImmediate(resolve));
    await act(page, "summary", set(page, { details: ["open", null] }), 1001);
    await act(page, "input", set(page, { input: ["aria-expanded", "true"] }));
    await act(page, "button", set(page, { button: ["aria-expanded", "true"] }));
    expect(await page.named("#ui_interaction")).toEqual([]);
  });

  it("lets the page report other components", async () => {
    const page = visit(["uiInteraction"]);
    const begin = page.api().beginUiInteraction;
    const finish = begin("color-picker", "dropdown");
    expect(finish("explode")).toBe(false);
    expect(finish("open")).toBe(true);
    expect(finish("open")).toBe(false);
    expect(begin("picker")("select")).toBe(true);
    expect(begin("a@b.example")).toBeUndefined();
    expect(begin("picker", "robot")).toBeUndefined();
    expect(await page.named("#ui_interaction")).toEqual([
      { name: "color-picker", type: "dropdown", action: "open" },
      { name: "picker", type: "other", action: "select" },
    ]);
  });
});

describe("copying", () => {
  function select(page: ReturnType<typeof visit>, selector: string) {
    const range = page.doc.createRange();
    range.selectNodeContents(page.doc.querySelector(selector)! as never);
    const selection = page.doc.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    page.fire(selector, "copy");
  }

  it("records the selected text of the page", async () => {
    const page = visit(
      ["clipboard"],
      `<pre id="install">npm install tool</pre>
       <section data-insightflare-name="intro"><p>Some <b>words</b></p></section>
       <p id="secret">Hello <i data-insightflare-mask>Ann</i></p>
       <p class="mail">Write to ann@mail.example</p>
       <div data-insightflare-private><p id="p">Private</p></div>
       <textarea>typed</textarea>`,
    );
    for (const selector of ["pre", "section p", "#secret", ".mail", "#p"])
      select(page, selector);
    // Three clicks: the selection ends where the next paragraph starts.
    const range = page.doc.createRange();
    range.setStart(page.doc.querySelector("section b")!.firstChild!, 0);
    range.setEnd(page.doc.querySelector("#secret")!, 0);
    const selection = page.doc.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    page.fire("section b", "copy");
    // Further, over a part that must not be read.
    range.setEnd(page.doc.querySelector(".mail")!, 0);
    page.fire("section b", "copy");
    page.fire("textarea", "copy");
    expect(await page.named("#copy")).toEqual([
      { name: "install", type: "code", text: "npm install tool", length: 16 },
      { name: "intro", type: "text", text: "Some words", length: 10 },
      { name: "secret", type: "text", length: 9 },
      { type: "text", length: 25 },
      { name: "intro", type: "text", text: "words", length: 5 },
      { type: "text", length: expect.any(Number) },
    ]);
  });

  it("leaves out the text, and takes what a copy button reports", async () => {
    const page = visit(["clipboard"], "<div><pre>go run .</pre></div><i></i>", {
      config: { clipboard: { recordText: false } },
    });
    expect(page.api().reportCopy(page.doc.querySelector("div"))).toBe(true);
    expect(page.api().reportCopy(page.doc.querySelector("i"))).toBe(false);
    expect(page.api().reportCopy("text")).toBe(false);
    expect(await page.named("#copy")).toEqual([{ type: "code", length: 8 }]);
  });
});

it("records each print dialog once", async () => {
  const page = visit(["printTracking"]);
  page.fire(page.win, "beforeprint");
  page.fire(page.win, "beforeprint", false);
  expect(page.api().reportPrintDialog("invoice")).toBe(true);
  page.fire(page.win, "beforeprint");
  page.wait(1000);
  page.fire(page.win, "beforeprint");
  expect(page.api().reportPrintDialog()).toBe(true);
  expect(await page.named("#print")).toEqual([{}, { name: "invoice" }, {}, {}]);
});

describe("losing the connection", () => {
  const connected = (effectiveType?: string, options: LoadOptions = {}) =>
    visit(["networkConnectivity"], "", {
      before(win) {
        Object.defineProperty(win.navigator, "connection", {
          value: { effectiveType },
        });
      },
      ...options,
    });

  it("reports how long it was gone, once it is back for good", async () => {
    const page = connected("4g");
    page.fire(page.win, "offline");
    page.wait(5000);
    page.fire(page.win, "online");
    page.wait(500);
    page.fire(page.win, "offline");
    page.wait(2500);
    page.fire(page.win, "online");
    page.wait(999);
    expect(await page.named("#network_change")).toEqual([]);
    page.wait(1);
    expect(await page.named("#network_change")).toEqual([
      { offlineMs: 8000, effectiveType: "4g" },
    ]);
  });

  it("ignores short interruptions, scripts and withdrawn consent", async () => {
    const page = connected("5g");
    const lose = (ms: number, isTrusted = true) => {
      page.fire(page.win, "offline", isTrusted);
      page.wait(ms);
      page.fire(page.win, "online", isTrusted);
    };
    lose(999);
    page.wait(1000);
    lose(5000, false);
    page.wait(1000);
    lose(5000);
    page.api().setMode("disabled");
    page.api().setMode("active");
    page.wait(1000);
    expect(await page.named("#network_change")).toEqual([]);
    lose(1000);
    page.wait(1000);
    expect(await page.named("#network_change")).toEqual([{ offlineMs: 1000 }]);
  });
});

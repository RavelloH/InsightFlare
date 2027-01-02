import {
  DEFAULT_ELEMENT_CLICK,
  DEFAULT_ELEMENT_IMPRESSION,
  DEFAULT_ENGAGEMENT,
} from "@insightflare/sdk-config/page-plugins";
import { validateCollectBatchV1 } from "@insightflare/sdk-core/collect-batch-v1";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import type { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { textOf } from "../src/features/elementsText";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { load, type LoadOptions } from "./harness";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});

function visit(features: TrackerFeature[], options: LoadOptions = {}) {
  const page = load(features, options);
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;

const named = async (page: Page, name: string) =>
  (await page.records()).filter((row) => row.name === name);
const route = (page: Page, url: string) => {
  page.win.history.pushState({}, "", url);
  vi.advanceTimersByTime(300);
};

describe("clicks on buttons", () => {
  const press = (page: Page, html: string, isTrusted = true) => {
    page.doc.body.innerHTML = html;
    page.doc.body.onclick = (event) => event.preventDefault();
    const event = new page.win.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    Object.defineProperty(event, "isTrusted", { value: isTrusted });
    (
      page.doc.querySelector("#x") ?? page.doc.body.firstElementChild!
    ).dispatchEvent(event as never);
  };
  const clicks = async (page: Page) =>
    (await named(page, "#element_click")).map((row) => row.properties);
  const configured = (part: object) => ({
    config: { elementClick: { ...DEFAULT_ELEMENT_CLICK, ...part } },
  });

  it("records every button by its name and text", async () => {
    const page = visit(["elementClick"]);
    press(
      page,
      '<div data-insightflare-group="plans"><button name="pro"> Choose <b id="x">Pro</b></button></div>',
    );
    press(page, '<button aria-label="Close"><svg></svg></button>');
    press(page, '<input type="button" value="Try it" id="try">');
    press(page, '<div role="button" title="Menu"></div>');
    press(page, '<a role="button" href="#">Open</a>');
    press(page, '<button id=":r1:"><img alt="Search"></button>');
    expect(await clicks(page)).toEqual([
      { type: "button", name: "pro", text: "Choose Pro", group: "plans" },
      { type: "button", text: "Close" },
      { type: "button", name: "try", text: "Try it" },
      { type: "button", text: "Menu" },
      { type: "button", text: "Open" },
      { type: "button", text: "Search" },
    ]);
  });

  it("leaves other elements, links and events of their own alone", async () => {
    const page = visit(["elementClick"]);
    for (const html of [
      "<p>Text</p>",
      '<a href="/next"><button id="x">Next</button></a>',
      '<input type="text">',
      '<button data-insightflare-event="buy">Buy</button>',
      "<button data-insightflare-ignore>No</button>",
    ])
      press(page, html);
    press(page, "<button>Robot</button>", false);
    expect(await clicks(page)).toEqual([]);
    press(
      page,
      '<form data-insightflare-event="signup" data-insightflare-event-trigger="submit"><button id="x">Go</button></form>',
    );
    expect(await clicks(page)).toEqual([
      { type: "button", name: "x", text: "Go" },
    ]);
  });

  it("records what the site points at, also a link", async () => {
    const page = visit(
      ["elementClick"],
      configured({ selectors: [".card"], recordText: false }),
    );
    press(page, '<div class="card" id="pro"><p id="x">Text</p></div>');
    press(page, '<a href="/a" data-insightflare-click="top_link">A</a>');
    press(page, '<div data-insightflare-click="hero"><i id="x"></i></div>');
    expect(await clicks(page)).toEqual([
      { type: "other", name: "pro" },
      { type: "link", name: "top_link" },
      { type: "other", name: "hero" },
    ]);
  });

  it("never sends what looks personal", async () => {
    const page = visit(["elementClick"]);
    press(page, "<button>ann@mail.example</button>");
    press(page, "<button>Call +1 555 123 4567</button>");
    press(page, "<button data-insightflare-mask>Ann</button>");
    press(page, `<button>${"long ".repeat(40)}</button>`);
    expect(await clicks(page)).toEqual([
      { type: "button" },
      { type: "button" },
      { type: "button" },
      { type: "button", text: "long ".repeat(13).slice(0, 64) },
    ]);
  });

  it("avoids innerText and value getter reads in the assembled plugin", async () => {
    const page = visit(["elementClick"]);
    const spyGetters = (
      element: Element,
      values: { innerText?: string; value?: string },
    ) => {
      const innerText = vi.fn(() => values.innerText);
      const value = vi.fn(() => values.value);
      Object.defineProperty(element, "innerText", {
        configurable: true,
        get: innerText,
      });
      Object.defineProperty(element, "value", {
        configurable: true,
        get: value,
      });
      return { innerText, value };
    };
    const clickElement = (element: Element) => {
      const event = new page.win.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      Object.defineProperty(event, "isTrusted", { value: true });
      element.dispatchEvent(event as never);
    };

    page.doc.body.innerHTML =
      '<button id="a" aria-label=" Close ">Ignored</button>' +
      '<input id="b" type="button">' +
      '<button id="c">Plain</button>' +
      '<button id="d" data-insightflare-mask>Secret</button>';

    const ariaButton = page.doc.querySelector("#a")!;
    const ariaSpies = spyGetters(ariaButton, {
      innerText: "Ignored",
      value: "Ignored",
    });
    const inputButton = page.doc.querySelector("#b")!;
    const inputSpies = spyGetters(inputButton, {
      innerText: "Ignored",
      value: "  Try it  ",
    });
    const plainButton = page.doc.querySelector("#c")!;
    const plainSpies = spyGetters(plainButton, {
      innerText: "  Save  ",
      value: "Ignored",
    });
    const maskedButton = page.doc.querySelector("#d")!;
    const maskedSpies = spyGetters(maskedButton, {
      innerText: "Secret",
      value: "Secret",
    });

    clickElement(ariaButton);
    clickElement(inputButton);
    clickElement(plainButton);
    clickElement(maskedButton);

    expect(ariaSpies.innerText).not.toHaveBeenCalled();
    expect(ariaSpies.value).not.toHaveBeenCalled();
    expect(inputSpies.innerText).not.toHaveBeenCalled();
    expect(inputSpies.value).toHaveBeenCalledTimes(1);
    expect(plainSpies.innerText).toHaveBeenCalledTimes(1);
    expect(plainSpies.value).not.toHaveBeenCalled();
    expect(maskedSpies.innerText).not.toHaveBeenCalled();
    expect(maskedSpies.value).not.toHaveBeenCalled();

    expect(await clicks(page)).toEqual([
      { type: "button", name: "a", text: "Close" },
      { type: "button", name: "b", text: "Try it" },
      { type: "button", name: "c", text: "Save" },
      { type: "button", name: "d" },
    ]);
  });
});

describe("textOf lazy getter access and fallback parity", () => {
  const spyGetters = (
    element: Element,
    values: { innerText?: string; value?: string },
  ) => {
    const innerText = vi.fn(() => values.innerText);
    const value = vi.fn(() => values.value);
    Object.defineProperty(element, "innerText", {
      configurable: true,
      get: innerText,
    });
    Object.defineProperty(element, "value", {
      configurable: true,
      get: value,
    });
    return { innerText, value };
  };

  it("reads innerText and value lazily while preserving fallback parity", () => {
    const page = visit([]);
    const mount = (html: string) => {
      page.doc.body.innerHTML = html;
      return page.doc.body.firstElementChild!;
    };

    const ariaButton = mount('<button aria-label="  Close  ">Body</button>');
    const ariaSpies = spyGetters(ariaButton, {
      innerText: "Body",
      value: "Body",
    });
    expect(textOf(ariaButton)).toBe("Close");
    expect(ariaSpies.innerText).not.toHaveBeenCalled();
    expect(ariaSpies.value).not.toHaveBeenCalled();

    const inputButton = mount('<input type="button">');
    const inputSpies = spyGetters(inputButton, {
      innerText: "Ignored",
      value: "  Submit  ",
    });
    expect(textOf(inputButton)).toBe("Submit");
    expect(inputSpies.innerText).not.toHaveBeenCalled();
    expect(inputSpies.value).toHaveBeenCalledTimes(1);

    const emptyInput = mount('<input type="button" title="Input Title">');
    const emptyInputSpies = spyGetters(emptyInput, {
      innerText: "Should not read",
      value: "   ",
    });
    expect(textOf(emptyInput)).toBe("Input Title");
    expect(emptyInputSpies.innerText).not.toHaveBeenCalled();
    expect(emptyInputSpies.value).toHaveBeenCalledTimes(1);

    const plainButton = mount("<button>Choose Pro</button>");
    const plainSpies = spyGetters(plainButton, {
      innerText: "  Choose   Pro  ",
      value: "Ignored",
    });
    expect(textOf(plainButton)).toBe("Choose Pro");
    expect(plainSpies.innerText).toHaveBeenCalledTimes(1);
    expect(plainSpies.value).not.toHaveBeenCalled();

    const blankAriaButton = mount('<button aria-label="   ">Fallback</button>');
    const blankAriaSpies = spyGetters(blankAriaButton, {
      innerText: "  Fallback  ",
      value: "Ignored",
    });
    expect(textOf(blankAriaButton)).toBe("Fallback");
    expect(blankAriaSpies.innerText).toHaveBeenCalledTimes(1);
    expect(blankAriaSpies.value).not.toHaveBeenCalled();

    const titleDiv = mount('<div role="button" title="Menu"></div>');
    const titleSpies = spyGetters(titleDiv, {
      innerText: "   ",
      value: "Ignored",
    });
    expect(textOf(titleDiv)).toBe("Menu");
    expect(titleSpies.innerText).toHaveBeenCalledTimes(1);
    expect(titleSpies.value).not.toHaveBeenCalled();

    const imgButton = mount('<button><img alt="Search"></button>');
    const imgSpies = spyGetters(imgButton, {
      innerText: "",
      value: "Ignored",
    });
    expect(textOf(imgButton)).toBe("Search");
    expect(imgSpies.innerText).toHaveBeenCalledTimes(1);
    expect(imgSpies.value).not.toHaveBeenCalled();

    const svgElement = mount('<svg title="Icon"></svg>');
    const svgSpies = spyGetters(svgElement, {
      innerText: undefined,
      value: undefined,
    });
    expect(textOf(svgElement)).toBe("Icon");
    expect(svgSpies.innerText).toHaveBeenCalledTimes(1);
    expect(svgSpies.value).not.toHaveBeenCalled();
  });

  it("skips both getters on masked elements and still redacts PII", () => {
    const page = visit([]);
    const mount = (html: string) => {
      page.doc.body.innerHTML = html;
      return page.doc.body.firstElementChild!;
    };

    const maskedSelf = mount(
      '<button data-insightflare-mask aria-label="Ann">Ann</button>',
    );
    const maskedSelfSpies = spyGetters(maskedSelf, {
      innerText: "Ann",
      value: "Ann",
    });
    expect(textOf(maskedSelf)).toBeUndefined();
    expect(maskedSelfSpies.innerText).not.toHaveBeenCalled();
    expect(maskedSelfSpies.value).not.toHaveBeenCalled();

    const maskedParent = mount(
      "<div data-insightflare-private><button>Secret</button></div>",
    );
    const childButton = maskedParent.querySelector("button")!;
    const maskedParentSpies = spyGetters(childButton, {
      innerText: "Secret",
      value: "Secret",
    });
    expect(textOf(childButton)).toBeUndefined();
    expect(maskedParentSpies.innerText).not.toHaveBeenCalled();
    expect(maskedParentSpies.value).not.toHaveBeenCalled();

    const maskedDescendant = mount(
      "<button><span data-insightflare-ignore>Secret</span></button>",
    );
    const maskedDescSpies = spyGetters(maskedDescendant, {
      innerText: "Secret",
      value: "Secret",
    });
    expect(textOf(maskedDescendant)).toBeUndefined();
    expect(maskedDescSpies.innerText).not.toHaveBeenCalled();
    expect(maskedDescSpies.value).not.toHaveBeenCalled();

    const emailAria = mount(
      '<button aria-label="ann@mail.example">OK</button>',
    );
    const emailAriaSpies = spyGetters(emailAria, {
      innerText: "OK",
      value: "OK",
    });
    expect(textOf(emailAria)).toBeUndefined();
    expect(emailAriaSpies.innerText).not.toHaveBeenCalled();
    expect(emailAriaSpies.value).not.toHaveBeenCalled();

    const phoneButton = mount("<button>Call +1 555 123 4567</button>");
    const phoneSpies = spyGetters(phoneButton, {
      innerText: "Call +1 555 123 4567",
      value: "Ignored",
    });
    expect(textOf(phoneButton)).toBeUndefined();
    expect(phoneSpies.innerText).toHaveBeenCalledTimes(1);
    expect(phoneSpies.value).not.toHaveBeenCalled();
  });

  it("keeps the minified elements fragments within 737 raw bytes", () => {
    const totalBytes =
      Buffer.byteLength(TRACKER_FRAGMENTS.elementsCore, "utf8") +
      Buffer.byteLength(TRACKER_FRAGMENTS.elementsName, "utf8") +
      Buffer.byteLength(TRACKER_FRAGMENTS.elementsText, "utf8");
    expect(totalBytes).toBeLessThanOrEqual(737);
  });
});

describe("elements in view", () => {
  function screen(body: string, part = {}, features: TrackerFeature[] = []) {
    const watched = new Set<object>();
    let report: (entries: object[]) => void = () => {};
    let disconnected = 0;
    const page = visit([...features, "elementImpression"], {
      config: {
        elementImpression: { ...DEFAULT_ELEMENT_IMPRESSION, ...part },
      },
      before(win: Window) {
        win.document.body.innerHTML = body;
        class Observer {
          constructor(callback: (entries: object[]) => void) {
            report = callback;
          }
          observe(element: object) {
            watched.add(element);
          }
          unobserve(element: object) {
            watched.delete(element);
          }
          disconnect() {
            disconnected += 1;
            watched.clear();
          }
        }
        Object.defineProperty(win, "IntersectionObserver", {
          configurable: true,
          value: Observer,
        });
      },
    });
    return {
      page,
      watched,
      /** Report how much of an element can be seen, if it is still watched. */
      see(selector: string, ratio: number) {
        const target = page.doc.querySelector(selector)!;
        if (watched.has(target))
          report([
            { target, intersectionRatio: ratio, isIntersecting: ratio > 0 },
          ]);
      },
      impressions: async () =>
        (await named(page, "#element_impression")).map((row) => row.properties),
      disconnected: () => disconnected,
    };
  }
  const HERO = '<p data-insightflare-impression="hero"></p>';

  it("needs enough of the element for long enough without a break", async () => {
    const { see, impressions } = screen(
      `<div data-insightflare-group="top">${HERO}</div>`,
    );
    see("p", 0.6);
    vi.advanceTimersByTime(900);
    see("p", 0.4);
    vi.advanceTimersByTime(900);
    see("p", 0.5);
    vi.advanceTimersByTime(500);
    see("p", 0.8);
    vi.advanceTimersByTime(499);
    expect(await impressions()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(await impressions()).toEqual([
      { name: "hero", group: "top", visibleRatio: 80 },
    ]);
    see("p", 0);
    see("p", 1);
    vi.advanceTimersByTime(2000);
    expect(await impressions()).toHaveLength(1);
  });

  it("counts a name once per page view", async () => {
    const t = screen(`${HERO}<i data-insightflare-impression="hero"></i>`, {}, [
      "pageview",
      "spa",
    ]);
    for (const selector of ["p", "i"]) t.see(selector, 1);
    vi.advanceTimersByTime(1000);
    expect(await t.impressions()).toHaveLength(1);
    // Still the same view with another address.
    t.page.win.history.replaceState({}, "", "/start?tab=2");
    vi.advanceTimersByTime(300);
    route(t.page, "/next");
    t.see("p", 1);
    vi.advanceTimersByTime(1000);
    expect(await t.impressions()).toHaveLength(2);
  });

  it("finds elements added later, and those chosen by a selector", async () => {
    const { page, see, impressions, watched } = screen(
      '<div class="card" id="pro"></div><div class="card"></div>',
      { selectors: [".card"], minVisibleMs: 100 },
    );
    expect(watched.size).toBe(2);
    const box = page.doc.createElement("section");
    box.innerHTML = HERO;
    page.doc.body.append("text", box);
    await page.win.happyDOM.whenAsyncComplete();
    see("p", 1);
    see(".card", 1);
    see(".card:not([id])", 1);
    vi.advanceTimersByTime(100);
    // One without any name could not be told from others.
    expect((await impressions()).map(({ name }) => name)).toEqual([
      "hero",
      "pro",
    ]);
  });

  it("sees nothing in a hidden tab, or in what is gone or private", async () => {
    const t = screen(HERO + '<i data-insightflare-impression="x"></i>');
    t.see("p", 1);
    t.page.hide();
    expect(t.watched.size).toBe(0);
    vi.advanceTimersByTime(2000);
    t.page.show();
    t.see("p", 1);
    t.see("i", 1);
    t.page.doc.querySelector("p")!.remove();
    t.page.doc.body.setAttribute("data-insightflare-ignore", "");
    vi.advanceTimersByTime(2000);
    expect(await t.impressions()).toEqual([]);
  });

  it("stops watching without permission", async () => {
    const t = screen(HERO);
    t.see("p", 1);
    t.page.api().setMode("disabled");
    expect(t.watched.size).toBe(0);
    vi.advanceTimersByTime(2000);
    expect(await t.impressions()).toEqual([]);
    t.page.api().setMode("active");
    expect(t.watched.size).toBe(1);
  });
});

describe("time spent on a page", () => {
  function reading(
    part = {},
    features: TrackerFeature[] = ["pageview"],
    extra: LoadOptions = {},
  ) {
    let now = 0;
    const page = visit([...features, "engagement"], {
      ...extra,
      config: {
        ...extra.config,
        engagement: { ...DEFAULT_ENGAGEMENT, ...part },
      },
      monotonicNow: () => now,
    });
    return {
      page,
      at(time: number) {
        now = time;
      },
      act(type = "wheel", isTrusted = true) {
        const event = new page.win.Event(type, { bubbles: true });
        Object.defineProperty(event, "isTrusted", { value: isTrusted });
        page.doc.body.dispatchEvent(event);
      },
      times: async () =>
        (await named(page, "#engagement")).map((row) => row.properties),
    };
  }

  it("counts until the visitor has been idle for a while", async () => {
    const t = reading({ idleTimeoutMs: 5000 });
    t.at(4000);
    for (const type of ["pointerdown", "keydown", "wheel", "touchmove"])
      t.act(type);
    t.at(12_000);
    t.act("wheel", false);
    t.at(20_000);
    t.act();
    t.at(21_500);
    t.page.hide();
    t.page.pagehide();
    expect(await t.times()).toEqual([
      {
        // Up to 9 seconds, then from 20 to 21.5.
        activeMs: 10_500,
        visibleMs: 21_500,
        idleMs: 11_000,
        endReason: "hidden",
        method: "activity_timeout",
      },
    ]);
    const [view] = await t.page.records();
    expect((await named(t.page, "#engagement"))[0].identity.visitId).toBe(
      view.visitId,
    );
  });

  it("starts again on another page and when the tab comes back", async () => {
    const t = reading({}, ["pageview", "spa", "lifecycle"]);
    t.at(3000);
    route(t.page, "/next");
    t.at(5000);
    t.page.hide();
    t.at(60_000);
    t.page.show();
    t.at(60_500);
    t.page.hide();
    t.page.show();
    t.at(62_500);
    t.page.pagehide();
    const times = await t.times();
    expect(times.map(({ endReason }) => endReason)).toEqual([
      "route",
      "hidden",
      "leave",
    ]);
    expect(times.map(({ visibleMs }) => visibleMs)).toEqual([3000, 2000, 2000]);
  });

  it("forgets time from before a change of consent", async () => {
    const t = reading();
    t.at(5000);
    t.page.api().setMode("disabled");
    t.at(8000);
    t.page.hide();
    expect(await t.times()).toEqual([]);
    t.page.show();
    t.page.api().setMode("active");
    t.at(10_000);
    t.page.pagehide();
    expect((await t.times()).map(({ visibleMs }) => visibleMs)).toEqual([2000]);
  });

  it("works without page views", async () => {
    const t = reading({}, []);
    t.at(2000);
    t.page.pagehide();
    const [row] = await named(t.page, "#engagement");
    expect(row.identity).toEqual({ kind: "standalone" });
    expect(row.properties.activeMs).toBe(2000);
  });

  it("leaves with the last request of a page", async () => {
    let now = 0;
    const page = visit(["pageview", "engagement", "queue"], {
      config: { queue: { batch: 10, wait: 30_000, retries: 0, max: 10 } },
      monotonicNow: () => now,
    });
    now = 2500;
    page.pagehide();
    expect(await named(page, "#engagement")).toHaveLength(1);
    expect(page.sent).toHaveLength(1);
  });

  it("closes the prior visit segment at a beforeSend-vetoed SPA route and suppresses vetoed-route activity", async () => {
    const t = reading({}, ["pageview", "spa"], {
      url: "https://example.com/public",
      options: {
        beforeSend(record) {
          if (record.kind === "pageview" && record.context.pathname === "/veto")
            return null;
          return record;
        },
      },
    });
    const publicVisitId = t.page.api().getVisitId();
    expect(publicVisitId).toBeTruthy();

    t.at(2000);
    route(t.page, "/veto");
    expect(t.page.api().getVisitId()).toBeNull();

    t.at(12_000);
    t.act("pointerdown");

    t.at(14_000);
    route(t.page, "/after");
    const afterVisitId = t.page.api().getVisitId();
    expect(afterVisitId).toBeTruthy();
    expect(afterVisitId).not.toBe(publicVisitId);

    t.at(16_000);
    t.page.pagehide();

    const rows = await named(t.page, "#engagement");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      identity: { kind: "visit", visitId: publicVisitId },
      context: { pathname: "/public" },
      properties: {
        activeMs: 2000,
        visibleMs: 2000,
        idleMs: 0,
        endReason: "route",
        method: "activity_timeout",
      },
    });
    expect(rows[1]).toMatchObject({
      identity: { kind: "visit", visitId: afterVisitId },
      context: { pathname: "/after" },
      properties: {
        activeMs: 2000,
        visibleMs: 2000,
        idleMs: 0,
        endReason: "leave",
        method: "activity_timeout",
      },
    });
    for (const batch of t.page.sent) {
      const parsed = validateCollectBatchV1(
        JSON.parse(String(batch.init?.body)),
      );
      expect(parsed.ok).toBe(true);
    }
  });

  it("suppresses standalone engagement on a beforeSend-vetoed manual api.page() route", async () => {
    const t = reading({}, [], {
      url: "https://example.com/public",
      options: {
        beforeSend(record) {
          if (record.kind === "pageview" && record.context.pathname === "/veto")
            return null;
          return record;
        },
      },
    });
    t.page.api().page();
    const publicVisitId = t.page.api().getVisitId();
    expect(publicVisitId).toBeTruthy();

    t.at(2000);
    t.page.win.history.pushState({}, "", "/veto");
    t.page.api().page();
    expect(t.page.api().getVisitId()).toBeNull();

    t.at(12_000);
    t.act("pointerdown");

    t.at(14_000);
    t.page.win.history.pushState({}, "", "/after");
    t.page.api().page();
    const afterVisitId = t.page.api().getVisitId();
    expect(afterVisitId).toBeTruthy();

    t.at(16_000);
    t.page.pagehide();

    const rows = await named(t.page, "#engagement");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      identity: { kind: "visit", visitId: publicVisitId },
      context: { pathname: "/public" },
      properties: { activeMs: 2000, visibleMs: 2000, endReason: "route" },
    });
    expect(rows[1]).toMatchObject({
      identity: { kind: "visit", visitId: afterVisitId },
      context: { pathname: "/after" },
      properties: { activeMs: 2000, visibleMs: 2000, endReason: "leave" },
    });
  });

  it("handles initial veto and repeated consecutive vetoes without fabricating visits or engagement", async () => {
    const t = reading({}, ["pageview", "spa"], {
      url: "https://example.com/veto-0",
      options: {
        beforeSend(record) {
          if (
            record.kind === "pageview" &&
            record.context.pathname.startsWith("/veto")
          )
            return null;
          return record;
        },
      },
    });
    expect(t.page.api().getVisitId()).toBeNull();
    t.at(3000);
    t.act("pointerdown");

    t.at(5000);
    route(t.page, "/public");
    const publicVisitId = t.page.api().getVisitId();
    expect(publicVisitId).toBeTruthy();

    t.at(7000);
    route(t.page, "/veto-1");
    expect(t.page.api().getVisitId()).toBeNull();
    t.at(9000);
    t.act("pointerdown");

    t.at(10_000);
    route(t.page, "/veto-2");
    expect(t.page.api().getVisitId()).toBeNull();
    t.at(11_000);
    t.act("pointerdown");

    t.at(13_000);
    route(t.page, "/after");
    const afterVisitId = t.page.api().getVisitId();
    expect(afterVisitId).toBeTruthy();
    expect(afterVisitId).not.toBe(publicVisitId);

    t.at(15_000);
    t.page.pagehide();

    const rows = await named(t.page, "#engagement");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      identity: { kind: "visit", visitId: publicVisitId },
      context: { pathname: "/public" },
      properties: { activeMs: 2000, visibleMs: 2000, endReason: "route" },
    });
    expect(rows[1]).toMatchObject({
      identity: { kind: "visit", visitId: afterVisitId },
      context: { pathname: "/after" },
      properties: { activeMs: 2000, visibleMs: 2000, endReason: "leave" },
    });
  });

  it("does not emit prior engagement when consent is revoked inside beforeSend, and recovers cleanly when consent returns", async () => {
    const t = reading({}, ["pageview", "spa"], {
      url: "https://example.com/public",
      options: {
        beforeSend(record) {
          if (
            record.kind === "pageview" &&
            record.context.pathname === "/veto"
          ) {
            t.page.api().setMode("disabled");
            return null;
          }
          return record;
        },
      },
    });
    expect(t.page.api().getVisitId()).toBeTruthy();

    t.at(2000);
    route(t.page, "/veto");
    expect(t.page.api().getMode()).toBe("disabled");
    expect(t.page.api().getVisitId()).toBeNull();
    expect(await named(t.page, "#engagement")).toEqual([]);

    t.at(6000);
    t.act("pointerdown");
    t.page.hide();
    t.page.show();
    expect(await named(t.page, "#engagement")).toEqual([]);

    t.at(10_000);
    t.page.win.history.pushState({}, "", "/recovered");
    t.page.api().setMode("active");
    const recoveredVisitId = t.page.api().getVisitId();
    expect(recoveredVisitId).toBeTruthy();

    t.at(12_000);
    t.page.pagehide();

    const rows = await named(t.page, "#engagement");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      identity: { kind: "visit", visitId: recoveredVisitId },
      context: { pathname: "/recovered" },
      properties: { activeMs: 2000, visibleMs: 2000, endReason: "leave" },
    });
  });

  it("preserves the active engagement segment when api.page() is called re-entrantly inside beforeSend", async () => {
    let calledReentrant = false;
    const t = reading({}, ["pageview", "spa"], {
      url: "https://example.com/public",
      options: {
        beforeSend(record) {
          if (
            record.kind === "event" &&
            record.name === "ping" &&
            !calledReentrant
          ) {
            calledReentrant = true;
            t.page.api().page();
          }
          return record;
        },
      },
    });
    const publicVisitId = t.page.api().getVisitId();
    expect(publicVisitId).toBeTruthy();

    t.at(2000);
    expect(t.page.api().track("ping")).toBe(true);
    expect(calledReentrant).toBe(true);
    expect(t.page.api().getVisitId()).toBe(publicVisitId);

    t.at(5000);
    t.page.pagehide();

    const rows = await named(t.page, "#engagement");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      identity: { kind: "visit", visitId: publicVisitId },
      context: { pathname: "/public" },
      properties: { activeMs: 5000, visibleMs: 5000, endReason: "leave" },
    });
  });

  it("observes sub-1s live mode withdrawal and re-authorization on wheel and touchmove", async () => {
    const options: Record<string, unknown> = { mode: "active" };
    const t = reading({ idleTimeoutMs: 5000 }, ["pageview"], { options });
    const firstVisitId = t.page.api().getVisitId();
    expect(firstVisitId).toBeTruthy();

    // Do not call api.getMode()/getVisitId() between transitions so only the
    // sub-1s wheel and touchmove events can observe the live options changes.
    t.at(300);
    options.mode = "disabled";
    t.act("wheel");

    t.at(700);
    options.mode = "active";
    t.act("touchmove");

    t.at(3000);
    t.page.pagehide();

    const records = await t.page.records();
    const pageviews = records.filter((record) => record.kind === "pageview");
    expect(pageviews).toHaveLength(2);
    expect(pageviews[0].visitId).toBe(firstVisitId);
    expect(pageviews[1].visitId).toBeTruthy();
    expect(pageviews[1].visitId).not.toBe(firstVisitId);
    expect(pageviews[1].previousVisitId).toBeUndefined();

    const rows = await named(t.page, "#engagement");
    expect(rows).toEqual([
      expect.objectContaining({
        identity: { kind: "visit", visitId: pageviews[1].visitId },
        properties: {
          activeMs: 2300,
          visibleMs: 2300,
          idleMs: 0,
          endReason: "leave",
          method: "activity_timeout",
        },
      }),
    ]);
  });

  it("throttles engagement accounting to once per second on wheel and touchmove bursts", async () => {
    const t = reading({ idleTimeoutMs: 2000 }, ["pageview"]);

    // Sub-1s bursts do not extend the idle deadline.
    t.at(500);
    for (let i = 0; i < 100; i++) {
      t.act("wheel");
      t.act("touchmove");
    }
    t.at(2500);
    t.page.pagehide();
    expect(await t.times()).toEqual([
      {
        activeMs: 2000,
        visibleMs: 2500,
        idleMs: 500,
        endReason: "leave",
        method: "activity_timeout",
      },
    ]);
  });

  it("skips privacy signal reads on scroll while runtime-disabled and resumes on live re-grant", async () => {
    let dntReads = 0;
    let gpcReads = 0;
    const options: Record<string, unknown> = { mode: "active" };
    const t = reading({ idleTimeoutMs: 5000 }, ["pageview"], {
      options,
      before: (w) => {
        Object.defineProperty(w.navigator, "doNotTrack", {
          configurable: true,
          get: () => {
            dntReads++;
            return null;
          },
        });
        Object.defineProperty(w.navigator, "globalPrivacyControl", {
          configurable: true,
          get: () => {
            gpcReads++;
            return false;
          },
        });
      },
    });

    t.page.api().setMode("disabled");
    dntReads = 0;
    gpcReads = 0;
    t.at(2000);
    for (let i = 0; i < 5000; i++) {
      t.act("wheel");
      t.act("touchmove");
    }
    expect(dntReads).toBe(0);
    expect(gpcReads).toBe(0);

    options.mode = "disabled";
    t.act("wheel");
    expect(dntReads).toBe(0);
    expect(gpcReads).toBe(0);

    // Live re-grant has no active segment, so the next trusted event runs syncMode and resumes.
    options.mode = "active";
    t.act("wheel");
    expect(dntReads).toBeGreaterThan(0);
    expect(gpcReads).toBeGreaterThan(0);
    expect(t.page.api().getMode()).toBe("active");

    t.at(4000);
    t.page.pagehide();
    expect(await t.times()).toEqual([
      {
        activeMs: 2000,
        visibleMs: 2000,
        idleMs: 0,
        endReason: "leave",
        method: "activity_timeout",
      },
    ]);
  });
});

describe("pages that do not exist", () => {
  const errors = async (page: Page) =>
    (await named(page, "#404")).map((row) => [
      row.context.pathname,
      row.properties,
    ]);
  const marker = (win: Window) => {
    win.document.body.innerHTML = "<p data-insightflare-not-found></p>";
  };

  it("trusts the server first, then the settings, then the page", async () => {
    const url = "https://example.com/missing";
    for (const [options, detection] of [
      [{ url, navigationStatus: 404, before: marker }, "http_status"],
      [{ url, before: marker }, "configured_path"],
      [{ before: marker }, "marker"],
      [{ navigationStatus: 200 }, undefined],
    ] as const) {
      const page = visit(["pageview", "notFound"], options);
      vi.advanceTimersByTime(5000);
      expect((await errors(page)).map(([, properties]) => properties)).toEqual(
        detection ? [{ detection }] : [],
      );
    }
  });

  it("notices a message that appears late, and on the way out", async () => {
    for (const leave of [false, true]) {
      const page = visit(["pageview", "notFound"]);
      vi.advanceTimersByTime(1500);
      expect(await errors(page)).toEqual([]);
      marker(page.win);
      if (leave) page.pagehide();
      else vi.advanceTimersByTime(2500);
      expect(await errors(page)).toEqual([["/start", { detection: "marker" }]]);
    }
  });

  it("counts each page view once and ignores a message of the last one", async () => {
    const page = visit(["pageview", "spa", "notFound"], {
      navigationStatus: 404,
    });
    vi.advanceTimersByTime(5000);
    marker(page.win);
    page.hide();
    route(page, "/fine");
    // The router replaces the message a moment later.
    page.doc.body.innerHTML = "";
    vi.advanceTimersByTime(5000);
    marker(page.win);
    route(page, "/gone");
    marker(page.win);
    vi.advanceTimersByTime(5000);
    expect(await errors(page)).toEqual([
      ["/start", { detection: "http_status" }],
      ["/gone", { detection: "marker" }],
    ]);
  });

  it("takes a report from the page, with the address that was meant", async () => {
    const page = visit(["notFound"]);
    expect(page.api().reportNotFound("/shop/ann@mail.example?token=1#x")).toBe(
      true,
    );
    expect(page.api().reportNotFound()).toBe(false);
    expect(await errors(page)).toEqual([
      ["/start", { detection: "app", requestedPath: "/shop/:redacted" }],
    ]);
  });

  it("stays silent without permission", async () => {
    for (const options of [
      { options: { disable: ["notFound"] } },
      { options: { mode: "pending" } },
      { doNotTrack: "1" },
    ]) {
      const page = visit(["notFound"], { ...options, before: marker });
      vi.advanceTimersByTime(5000);
      expect(page.api().reportNotFound()).toBe(false);
      expect(await errors(page)).toEqual([]);
    }
    const page = visit(["notFound"], {
      before: marker,
      options: { mode: "pending" },
    });
    page.api().setMode("active");
    vi.advanceTimersByTime(0);
    expect(await errors(page)).toHaveLength(1);
  });
});

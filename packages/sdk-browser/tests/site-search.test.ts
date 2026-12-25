import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import { BASE_CONFIG, load, type LoadOptions } from "./harness";

const PAGE = ["pageview", "spa", "siteSearch"] as const;
const HOLD = 3000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});

function visit(path: string, options: LoadOptions = {}, features = PAGE) {
  const page = load(features, {
    ...options,
    url: "https://example.com" + path,
  });
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;

const searches = async (page: Page, wait = HOLD) => {
  vi.advanceTimersByTime(wait);
  return (await page.records()).filter((row) => row.name === "#site_search");
};
const properties = async (page: Page, wait = HOLD) =>
  (await searches(page, wait)).map((row) => row.properties);

const config = (part: object) => ({
  config: { siteSearch: { ...DEFAULT_SITE_SEARCH, storage: true, ...part } },
});

function fire(
  page: Page,
  target: { dispatchEvent(event: never): unknown },
  type: string,
  init: Record<string, unknown> = {},
  trusted = true,
) {
  const event = new page.win.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "isTrusted", { value: trusted });
  for (const [key, value] of Object.entries(init))
    Object.defineProperty(event, key, { value });
  target.dispatchEvent(event as never);
}

function box(page: Page, html: string) {
  page.doc.body.innerHTML = html;
  return page.doc.querySelector("input")!;
}
function type(page: Page, input: ReturnType<typeof box>, value: string) {
  input.value = value;
  fire(page, input, "input");
}
const go = (page: Page, url: string) => {
  page.win.history.pushState({}, "", url);
  vi.advanceTimersByTime(300);
};

it("records a results page once, with its page and visit", async () => {
  const page = visit("/find?tab=docs&q=%20Refund%20%20Policy%20");
  expect(await searches(page, HOLD - 1)).toEqual([]);
  const [search, ...more] = await searches(page, 1);
  expect(more).toEqual([]);
  const [view] = (await page.records()).filter((r) => r.kind === "pageview");
  expect(search).toMatchObject({
    identity: { kind: "visit", visitId: view.visitId },
    properties: { query: "refund policy", method: "url" },
    context: { pathname: "/find", title: "Start", language: "en-US" },
  });
});

it("takes the first parameter with a value and nothing else", async () => {
  expect(await properties(visit("/?s=two&q=&search=one"))).toEqual([
    { query: "one", method: "url" },
  ]);
  for (const path of ["/", "/?q=", "/?q=%20", "/?page=2", "/?Q=big"])
    expect(await properties(visit(path))).toEqual([]);
  expect(
    await properties(visit("/?wd=term&q=other", config({ params: ["wd"] }))),
  ).toEqual([{ query: "term", method: "url" }]);
});

it("sees the term even if the site does not collect query parameters", async () => {
  const page = visit("/find?q=first", {
    config: { ...BASE_CONFIG, query: false, ...config({}).config },
  });
  await searches(page);
  go(page, "/find?q=second");
  const rows = await searches(page);
  expect(rows.map((row) => row.properties.query)).toEqual(["first", "second"]);
  // The route opens no visit, so both belong to the one that is open.
  expect(rows[1].identity).toEqual(rows[0].identity);
  expect(rows[1].context.query).toBe("");
});

it("does not count paging, filters, a reload or a return as another search", async () => {
  const session = new Map<string, string>();
  const page = visit("/find?q=shoes", { session });
  go(page, "/find?q=shoes&page=2");
  go(page, "/find?q=Shoes&color=red");
  expect(await properties(page)).toHaveLength(1);
  expect(await properties(visit("/find?q=shoes", { session }))).toEqual([]);
  // Another term, and the same term on another results page, are new.
  expect(await properties(visit("/find?q=boots", { session }))).toHaveLength(1);
  expect(await properties(visit("/help?q=boots", { session }))).toHaveLength(1);
  // Only digests are kept.
  expect([...session.values()].join()).not.toMatch(/boots|help/);
});

it("counts again on a reload without storage", async () => {
  const session = new Map<string, string>();
  for (const options of [{ storageThrows: true }, config({ storage: false })]) {
    for (let i = 0; i < 2; i++)
      expect(
        await properties(visit("/find?q=shoes", { session, ...options })),
      ).toHaveLength(1);
    expect(session.size).toBe(0);
  }
});

it("counts a form handled by the page once, also on its results page", async () => {
  const session = new Map<string, string>();
  const page = visit("/", { session });
  const input = box(
    page,
    '<form role="search"><input name="term"><button></button></form>',
  );
  page.doc.addEventListener("submit", (event) => event.preventDefault());
  type(page, input, "Gift card");
  // Pressing the button leaves the box first.
  fire(page, input, "focusout");
  fire(page, input.form!, "submit");
  vi.advanceTimersByTime(0);
  go(page, "/find?q=gift+card");
  expect(await properties(page)).toEqual([
    { query: "gift card", method: "form" },
  ]);
  expect(await properties(visit("/find?q=gift+card", { session }))).toEqual([]);
});

it("leaves a form the browser submits to its results page", async () => {
  const page = visit("/");
  const input = box(page, '<form><input type="search" name="q"></form>');
  type(page, input, "gift card");
  fire(page, input, "keydown", { key: "Enter" });
  fire(page, input.form!, "submit");
  vi.advanceTimersByTime(0);
  page.pagehide();
  expect(await properties(page)).toEqual([]);
  // The same when the button takes the focus first.
  type(page, input, "gift card");
  fire(page, input, "focusout");
  fire(page, input.form!, "submit");
  vi.advanceTimersByTime(0);
  page.pagehide();
  expect(await properties(page)).toEqual([]);
});

it("counts a form whose results page does not show the term", async () => {
  for (const html of [
    '<form method="post"><input type="search" name="q"></form>',
    '<form role="search"><input name="term"></form>',
  ]) {
    const page = visit("/");
    const input = box(page, html);
    type(page, input, "gift card");
    fire(page, input, "keydown", { key: "Enter" });
    fire(page, input.form!, "submit");
    vi.advanceTimersByTime(0);
    page.pagehide();
    expect(await properties(page)).toEqual([
      { query: "gift card", method: "form" },
    ]);
  }
});

it("records a search box without a form on Enter or when it is left", async () => {
  const page = visit("/");
  const input = box(page, '<input type="search">');
  fire(page, input, "focusout");
  type(page, input, "a");
  fire(page, input, "focusout");
  type(page, input, "ab");
  fire(page, input, "keydown", { key: "Enter", isComposing: true });
  vi.advanceTimersByTime(HOLD);
  expect(await properties(page)).toEqual([]);
  fire(page, input, "keydown", { key: "Enter" });
  vi.advanceTimersByTime(0);
  // Left without another change.
  fire(page, input, "focusout");
  vi.advanceTimersByTime(HOLD);
  type(page, input, "ab");
  fire(page, input, "focusout");
  type(page, input, "退款");
  fire(page, input, "focusout");
  expect(await properties(page)).toEqual([
    { query: "ab", method: "input" },
    { query: "退款", method: "input" },
  ]);
});

it("ignores ordinary boxes and anything a script did", async () => {
  const page = visit("/");
  for (const html of [
    '<input type="text">',
    '<form><input name="q"></form>',
    '<div role="search"><input type="password"></div>',
    '<div role="search"><input type="email"></div>',
  ]) {
    const input = box(page, html);
    type(page, input, "something");
    fire(page, input, "focusout");
  }
  const input = box(page, '<input type="search">');
  input.value = "scripted";
  fire(page, input, "input", {}, false);
  fire(page, input, "focusout");
  expect(await properties(page)).toEqual([]);
});

it("can leave typing to the results page", async () => {
  const page = visit("/", config({ instant: false }));
  const input = box(page, '<input type="search">');
  type(page, input, "shoes");
  fire(page, input, "focusout");
  expect(await properties(page)).toEqual([]);
});

it("treats a term that is still being typed as one search", async () => {
  const page = visit("/find");
  for (const term of ["r", "ref", "refu", "ref", "refund"])
    go(page, "/find?q=" + term);
  expect(await properties(page)).toEqual([{ query: "refund", method: "url" }]);
  go(page, "/find?q=shipping");
  go(page, "/find?q=returns");
  expect((await properties(page)).slice(1)).toEqual([
    { query: "shipping", method: "url" },
    { query: "returns", method: "url" },
  ]);
});

it("adds the reported result count to the search it belongs to", async () => {
  const page = visit("/find?q=Refund");
  const report = page.api().reportSiteSearch;
  expect(report({ query: "refund ", resultCount: 0 })).toBe(true);
  expect(await properties(page)).toEqual([
    { query: "refund", method: "url", resultCount: 0 },
  ]);
  // Too late to add it, and not another search.
  expect(report({ query: "refund", resultCount: 3 })).toBe(false);
  expect(report({ query: "gift", resultCount: 12 })).toBe(true);
  // Results of an earlier keystroke.
  expect(report({ query: "gi", resultCount: 99 })).toBe(false);
  expect((await properties(page)).slice(1)).toEqual([
    { query: "gift", method: "app", resultCount: 12 },
  ]);
  for (const bad of [
    { query: "x", resultCount: -1 },
    { query: "x", resultCount: 1.5 },
    { query: " " },
    { resultCount: 1 },
    undefined,
    null,
  ])
    expect(report(bad)).toBe(false);
});

it("joins a report made before the first page view", async () => {
  const page = visit("/find?q=refund", { readyState: "loading" });
  page.api().reportSiteSearch({ query: "refund", resultCount: 4 });
  page.domReady();
  const rows = await searches(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    identity: { kind: "visit" },
    properties: { query: "refund", resultCount: 4 },
  });
});

it("sends a search that is still held when the page is left", async () => {
  const page = visit("/find?q=refund");
  page.pagehide();
  expect(await searches(page, 0)).toHaveLength(1);
});

it("keeps the search but not a term that looks personal", async () => {
  for (const term of [
    "jane@example.com",
    "+49 170 1234567",
    "138 0013 8000",
    "4111 1111 1111 1111",
    "11010519491231002X",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIi",
  ])
    expect(
      await properties(visit("/find?q=" + encodeURIComponent(term))),
    ).toEqual([{ method: "url" }]);
});

it("records no term if the site turned that off or masked the box", async () => {
  const off = visit("/find?q=refund", config({ recordQuery: false }));
  const [row] = await searches(off);
  expect(row.properties).toEqual({ method: "url" });

  const page = visit("/");
  for (const [mark, expected] of [
    ["data-insightflare-mask", [{ method: "input" }]],
    ["data-insightflare-ignore", []],
    ["data-insightflare-private", []],
  ] as const) {
    const before = (await properties(page)).length;
    const input = box(page, `<div ${mark}><input type="search"></div>`);
    type(page, input, "text for " + mark);
    fire(page, input, "focusout");
    expect((await properties(page)).slice(before)).toEqual(expected);
  }
});

it("skips excluded pages", async () => {
  const options = config({ excludePaths: ["/admin/", "/internal"] });
  for (const path of ["/admin/users", "/internal"])
    expect(await properties(visit(path + "?q=x", options))).toEqual([]);
  expect(await properties(visit("/internals?q=x", options))).toHaveLength(1);
});

it("works without automatic page views", async () => {
  const page = visit("/find?q=refund", {}, ["siteSearch"] as never);
  const rows = await searches(page, 0);
  expect(rows).toHaveLength(1);
  expect(rows[0].identity).toEqual({ kind: "standalone" });
  expect(rows[0].context.pathname).toBe("/find");
});

it("limits the searches of one visit", async () => {
  const page = visit("/");
  for (let i = 0; i < 60; i++) {
    page.api().reportSiteSearch({ query: `term ${i} end` });
    vi.advanceTimersByTime(HOLD);
  }
  expect(await searches(page)).toHaveLength(50);
});

it("collects nothing without permission and forgets it when revoked", async () => {
  const session = new Map<string, string>();
  for (const options of [
    { doNotTrack: "1" },
    { options: { mode: "disabled" } },
    { options: { disable: ["siteSearch"] } },
  ]) {
    const page = visit("/find?q=refund", { ...options, session });
    expect(page.api().reportSiteSearch({ query: "refund" })).toBe(false);
    expect(await searches(page)).toEqual([]);
    expect(session.size).toBe(0);
  }
  const page = visit("/find?q=refund", { session });
  page.api().setMode("disabled");
  expect(await searches(page)).toEqual([]);

  const known = visit("/find?q=refund", { session });
  expect(await searches(known)).toHaveLength(1);
  expect(session.size).toBe(1);
  known.api().setMode("disabled");
  expect(session.size).toBe(0);
});

it("lets beforeSend veto a search but not rewrite it", async () => {
  const veto = (edit: (row: Record<string, any>) => unknown) =>
    visit("/find?q=refund", {
      options: {
        beforeSend: (row: Record<string, any>) =>
          row.name === "#site_search" ? edit(row) : row,
      },
    });
  expect(await searches(veto(() => null))).toEqual([]);
  expect(
    await searches(veto((row) => ({ ...row, properties: { method: "app" } }))),
  ).toEqual([]);
});

it("ships nothing for sites without the plugin", () => {
  const code = assembleTracker(TRACKER_FRAGMENTS, [...PAGE.slice(0, 2)], {
    ...BASE_CONFIG,
    siteSearch: DEFAULT_SITE_SEARCH,
  });
  expect(code).not.toMatch(/siteSearch|SiteSearch|#site_search|searchword/);
});

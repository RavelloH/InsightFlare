import { afterEach, expect, it, vi } from "vitest";

import { load, type LoadOptions } from "./harness";

const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const page of open.splice(0)) page.win.close();
});
function visit(options: LoadOptions = {}, standalone = false) {
  const { before, ...rest } = options;
  const page = load(["pageview", "pwa"], {
    before(win) {
      if (standalone)
        Object.defineProperty(win.navigator, "standalone", { value: true });
      before?.(win);
    },
    ...rest,
  });
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;
const events = async (page: Page) =>
  (await page.records()).filter((row) => row.kind === "event");
const installed = (page: Page, isTrusted = true) => {
  const event = new page.win.Event("appinstalled");
  Object.defineProperty(event, "isTrusted", { value: isTrusted });
  page.win.dispatchEvent(event);
};

it("ships nothing to other sites", () => {
  const page = load(["pageview"]);
  open.push(page);
  expect(page.code).not.toMatch(/reportPwa|appinstalled|pwa_launch/);
});

it("records one launch and one installation in the visit", async () => {
  const page = visit({}, true);
  installed(page, false);
  installed(page);
  installed(page);
  expect(page.api().reportPwaInstalled({})).toBe(false);
  const rows = await events(page);
  expect(
    rows
      .map((row) => [row.name, row.properties])
      .sort(([a], [b]) => a.localeCompare(b)),
  ).toEqual([
    ["#pwa_install", { source: "browser_event" }],
    ["#pwa_launch", { displayMode: "standalone", detection: "platform" }],
  ]);
  expect(rows.at(-1)).toMatchObject({
    identity: { kind: "visit" },
    context: { pathname: "/start" },
  });
});

it("reports each prompt and its answer once", async () => {
  const page = visit();
  const { reportPwaPrompt } = page.api();
  const prompt = {};
  expect(reportPwaPrompt(prompt, "accepted")).toBe(false);
  expect(reportPwaPrompt(prompt, "shown")).toBe(true);
  expect(reportPwaPrompt(prompt, "shown")).toBe(false);
  expect(reportPwaPrompt(prompt, "accepted")).toBe(true);
  expect(reportPwaPrompt(prompt, "dismissed")).toBe(false);
  expect(reportPwaPrompt(null, "shown")).toBe(false);
  expect((await events(page)).map((row) => row.properties)).toEqual([
    { source: "app", outcome: "shown" },
    { source: "app", outcome: "accepted" },
  ]);
});

it("records nothing in a browser tab or without consent", async () => {
  const tab = visit();
  tab.win.dispatchEvent(new tab.win.Event("beforeinstallprompt"));
  expect(await events(tab)).toEqual([]);
  const denied = visit({ doNotTrack: "1" }, true);
  installed(denied);
  expect(denied.api().reportPwaInstalled({})).toBe(false);
  expect(await denied.records()).toEqual([]);
});

it("defers #pwa_launch until DOMContentLoaded opens the initial visit", async () => {
  const page = visit({ readyState: "loading" }, true);
  expect(await page.records()).toEqual([]);

  page.domReady();
  const records = await page.records();
  const pageviews = records.filter((row) => row.kind === "pageview");
  const launches = records.filter(
    (row) => row.kind === "event" && row.name === "#pwa_launch",
  );
  expect(pageviews).toHaveLength(1);
  expect(launches).toEqual([
    expect.objectContaining({
      name: "#pwa_launch",
      identity: { kind: "visit", visitId: pageviews[0].visitId },
      context: expect.objectContaining({ pathname: "/start" }),
      properties: { displayMode: "standalone", detection: "platform" },
    }),
  ]);
});

it("defers #pwa_launch until delayed client hints resolve and open the initial visit", async () => {
  let resolveHints!: (value: Record<string, unknown>) => void;
  const page = load(["hints", "pageview", "pwa"], {
    before(win) {
      Object.defineProperty(win.navigator, "standalone", { value: true });
      Object.defineProperty(win.navigator, "userAgentData", {
        configurable: true,
        value: {
          mobile: false,
          platform: "macOS",
          getHighEntropyValues: () =>
            new Promise((resolve) => {
              resolveHints = resolve;
            }),
        },
      });
    },
  });
  open.push(page);

  expect(await page.records()).toEqual([]);

  resolveHints({
    mobile: false,
    platform: "macOS",
    platformVersion: "15.0",
  });
  await page.settle();

  const records = await page.records();
  const pageviews = records.filter((row) => row.kind === "pageview");
  const launches = records.filter(
    (row) => row.kind === "event" && row.name === "#pwa_launch",
  );
  expect(pageviews).toHaveLength(1);
  expect(launches).toEqual([
    expect.objectContaining({
      name: "#pwa_launch",
      identity: { kind: "visit", visitId: pageviews[0].visitId },
      context: expect.objectContaining({ pathname: "/start" }),
      properties: { displayMode: "standalone", detection: "platform" },
    }),
  ]);
});

it("keeps standalone #pwa_launch when pageview is absent or runtime-disabled", async () => {
  const withoutPageview = load(["pwa"], {
    before(win) {
      Object.defineProperty(win.navigator, "standalone", { value: true });
    },
  });
  open.push(withoutPageview);
  expect(await events(withoutPageview)).toEqual([
    expect.objectContaining({
      name: "#pwa_launch",
      identity: { kind: "standalone" },
      properties: { displayMode: "standalone", detection: "platform" },
    }),
  ]);

  const disabledPageview = visit(
    {
      readyState: "loading",
      options: { disable: ["pageview"] },
    },
    true,
  );
  expect(await events(disabledPageview)).toEqual([
    expect.objectContaining({
      name: "#pwa_launch",
      identity: { kind: "standalone" },
      properties: { displayMode: "standalone", detection: "platform" },
    }),
  ]);
  disabledPageview.domReady();
  expect(
    (await disabledPageview.records()).filter((row) => row.kind === "pageview"),
  ).toEqual([]);
});

it.each(["loading", "complete"] as const)(
  "suppresses #pwa_launch on an excluded initial URL (%s) and attaches it to the first eligible SPA visit",
  async (readyState) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const page = load(["pageview", "spa", "pwa"], {
      readyState,
      config: { allowPageUrlHook: true },
      options: {
        transformUrl: (url: URL) =>
          url.pathname === "/start" ? null : url.pathname,
      },
      before(win) {
        Object.defineProperty(win.navigator, "standalone", { value: true });
      },
    });
    open.push(page);

    if (readyState === "loading") {
      page.domReady();
      await page.settle();
    }
    expect(await page.records()).toEqual([]);

    page.win.history.pushState({}, "", "/app");
    vi.advanceTimersByTime(300);
    await page.settle();

    const records = await page.records();
    const pageviews = records.filter((row) => row.kind === "pageview");
    const launches = records.filter(
      (row) => row.kind === "event" && row.name === "#pwa_launch",
    );
    expect(pageviews).toHaveLength(1);
    expect(pageviews[0]).toMatchObject({
      navigation: "route",
      context: { pathname: "/app" },
    });
    expect(launches).toEqual([
      expect.objectContaining({
        name: "#pwa_launch",
        identity: { kind: "visit", visitId: pageviews[0].visitId },
        context: expect.objectContaining({ pathname: "/app" }),
        properties: { displayMode: "standalone", detection: "platform" },
      }),
    ]);
  },
);

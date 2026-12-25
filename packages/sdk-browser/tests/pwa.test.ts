import { afterEach, expect, it } from "vitest";

import { load, type LoadOptions } from "./harness";

const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
});
function visit(options: LoadOptions = {}, standalone = false) {
  const page = load(["pageview", "pwa"], {
    before(win) {
      if (standalone)
        Object.defineProperty(win.navigator, "standalone", { value: true });
    },
    ...options,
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

import type { WebMcpConfig } from "@insightflare/sdk-config/webmcp";
import { afterEach, expect, it, vi } from "vitest";

import { load } from "./harness";

const webMcp: WebMcpConfig = {
  toolKeys: ["search_docs"],
  recordErrors: false,
  maxConcurrent: 1,
  maxPerMinute: 2,
};
const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});
function visit(change: Partial<WebMcpConfig> = {}) {
  const page = load(["pageview", "webMcp"], {
    config: { webMcp: { ...webMcp, ...change } },
    before(win) {
      Object.defineProperty(win.document, "modelContext", {
        get() {
          throw Error("must not look for tools");
        },
      });
    },
  });
  open.push(page);
  return page;
}
const events = async (page: ReturnType<typeof visit>) =>
  (await page.records()).filter((row) => row.kind === "event");

it("records calls of listed tools in the visit, within the limits", async () => {
  const page = visit();
  const { beginWebMcpCall } = page.api();
  expect(beginWebMcpCall("other")).toBeUndefined();
  const finish = beginWebMcpCall("search_docs");
  expect(beginWebMcpCall("search_docs")).toBeUndefined();
  expect(finish("failure", "private exception")).toBe(true);
  expect(finish("success")).toBe(false);
  expect(beginWebMcpCall("search_docs")("success")).toBe(true);
  expect(beginWebMcpCall("search_docs")).toBeUndefined();
  const rows = await events(page);
  expect(rows.map((row) => row.properties)).toEqual(
    ["failure", "success"].map((outcome) => ({
      toolKey: "search_docs",
      invocation: "app_adapter",
      outcome,
      durationMs: expect.any(Number),
    })),
  );
  expect(rows[0]).toMatchObject({
    identity: { kind: "visit" },
    context: { pathname: "/start" },
  });
});

it("records known reasons of failures if the site wants them", async () => {
  const page = visit({ recordErrors: true });
  page.api().beginWebMcpCall("search_docs")("failure", "timeout");
  page.api().beginWebMcpCall("search_docs")("cancelled", "timeout");
  const [failure, cancelled] = await events(page);
  expect(failure.properties.errorCode).toBe("timeout");
  expect(cancelled.properties).not.toHaveProperty("errorCode");
});

it("forgets calls when collection stops", async () => {
  const page = visit();
  const finish = page.api().beginWebMcpCall("search_docs");
  page.api().setMode("disabled");
  page.api().setMode("active");
  expect(finish("success")).toBe(false);
  expect(await events(page)).toEqual([]);
});

it("frees the place of a tool that never answers", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const page = visit();
  // The plugin uses the timers of the window.
  page.win.setTimeout = setTimeout as never;
  page.win.clearTimeout = clearTimeout as never;
  page.api().beginWebMcpCall("search_docs");
  expect(page.api().beginWebMcpCall("search_docs")).toBeUndefined();
  vi.advanceTimersByTime(300000);
  expect(page.api().beginWebMcpCall("search_docs")).toBeDefined();
});

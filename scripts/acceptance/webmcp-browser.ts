/** Local-only smoke: one Chromium page; /submit is intercepted in memory. */
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { chromium } from "@playwright/test";

const config = {
  site: "test-site",
  token: "synthetic-token",
  query: false,
  hash: false,
  window: 1000,
  respectPrivacySignals: false,
};
const webMcp = {
  toolKeys: ["search_docs"],
  recordErrors: false,
  maxConcurrent: 4,
  maxPerMinute: 20,
};
const off = assembleTracker(TRACKER_FRAGMENTS, [], config);
const on = assembleTracker(TRACKER_FRAGMENTS, ["webMcp"], {
  ...config,
  webMcp,
});
const sizes = (s: string) => ({
  raw: Buffer.byteLength(s),
  gzip: gzipSync(s).length,
  brotli: brotliCompressSync(s).length,
});
assert.equal(off.includes("beginWebMcpCall"), false);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const rows: Array<{
    identity: unknown;
    context: unknown;
    properties: Record<string, unknown>;
  }> = [];
  const requests: string[] = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, "http://localhost:19517");
    requests.push(url.pathname);
    if (url.pathname === "/submit") {
      rows.push(...route.request().postDataJSON().records);
      await route.fulfill({ status: 204 });
    } else if (url.pathname === "/script.js")
      await route.fulfill({ contentType: "application/javascript", body: on });
    else if (url.pathname === "/synthetic-private")
      await route.fulfill({
        contentType: "text/html",
        body: '<!DOCTYPE html><script src="/script.js?siteId=test-site"></script>',
      });
    else await route.abort();
  });
  await page.goto("http://localhost:19517/synthetic-private?token=secret#frag");
  const observation = await page.evaluate(async () => {
    type Tool = {
      name: string;
      description: string;
      inputSchema: object;
      execute: (input: unknown) => Promise<string>;
    };
    type NativeApi = {
      registerTool: (tool: Tool) => Promise<void>;
      getTools: () => Promise<{ name: string }[]>;
      executeTool: (tool: unknown, input: unknown) => Promise<unknown>;
    };
    const ctx = (document as Document & { modelContext?: NativeApi })
      .modelContext;
    const direct = Reflect.get(window, "insightflare");
    const handler = {
      async execute(_input: unknown) {
        const finish = direct.beginWebMcpCall("search_docs");
        if (!finish || !finish("success") || finish("failure"))
          throw Error("bad observation lifecycle");
        return "synthetic-private-result";
      },
    };
    const hasNative =
      !!ctx &&
      [ctx.registerTool, ctx.getTools, ctx.executeTool].every(
        (v) => typeof v === "function",
      );
    if (hasNative && ctx) {
      await ctx.registerTool({
        name: "search_docs",
        description: "Synthetic test tool",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
        },
        execute: handler.execute,
      });
      const tool = (await ctx.getTools()).find((t) => t.name === "search_docs");
      if (!tool) throw Error("Tool registration unavailable");
      await ctx.executeTool(tool, { query: "synthetic-private-arg" });
    } else await handler.execute({ query: "synthetic-private-arg" });
    return {
      hasNative,
      mode: hasNative
        ? "registered handler invoked through browser"
        : "explicit app adapter only",
    };
  });
  await page.waitForTimeout(150);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(row.identity, { kind: "standalone" });
  assert.deepEqual(row.context, {
    hostname: "localhost",
    pathname: "/__insightflare_path_withheld__",
  });
  assert.deepEqual(
    Object.keys(row.properties).sort(),
    ["toolKey", "durationMs", "outcome", "invocation"].sort(),
  );
  assert.equal(row.properties.invocation, "app_adapter");
  assert.equal(row.properties.toolKey, "search_docs");
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-private|secret|#frag/);
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        ...observation,
        requests,
        received: rows.length,
        off: sizes(off),
        on: sizes(on),
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}

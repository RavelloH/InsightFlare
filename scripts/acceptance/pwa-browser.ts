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
const off = assembleTracker(TRACKER_FRAGMENTS, [], config),
  on = assembleTracker(TRACKER_FRAGMENTS, ["pwa"], config);
const sizes = (s: string) => ({
  raw: Buffer.byteLength(s),
  gzip: gzipSync(s).length,
  brotli: brotliCompressSync(s).length,
});
assert.equal(off.includes("reportPwa"), false);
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
      assert.equal((await route.request().allHeaders()).referer, undefined);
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

  await page.evaluate(() => {
    const sdk = Reflect.get(window, "insightflare"),
      p = {};
    dispatchEvent(new Event("appinstalled"));
    dispatchEvent(new Event("beforeinstallprompt"));
    sdk.reportPwaPrompt(p, "shown");
    sdk.reportPwaPrompt(p, "dismissed");
    sdk.reportPwaInstalled(p);
    sdk.reportPwaInstalled(p);
  });
  await page.waitForFunction(() => true);
  await page.waitForTimeout(300);
  assert.deepEqual(
    rows.map((r) => r.properties),
    [
      { source: "app", outcome: "shown" },
      { source: "app", outcome: "dismissed" },
      { source: "app_confirmed" },
    ],
  );
  assert.doesNotMatch(JSON.stringify(rows), /secret|synthetic-private|#frag/);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      received: rows.length,
      off: sizes(off),
      on: sizes(on),
      scope: "application evidence; not a native installation",
    }),
  );
} finally {
  await browser.close();
}

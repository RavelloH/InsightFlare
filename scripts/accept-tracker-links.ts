import assert from "node:assert/strict";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import type { CollectRecordV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { chromium } from "@playwright/test";
async function main() {
  const config = {
    site: "test",
    token: "test",
    query: true,
    hash: true,
    window: 30000,
    respectPrivacySignals: false,
    internalLinks: { paths: ["/docs"], hosts: [], keys: [] },
    contactLinks: { channels: ["email"], keys: [] },
    shareTracking: { channels: ["native"], keys: [] },
  };
  const disabled = assembleTracker(TRACKER_FRAGMENTS, [], config);
  assert.doesNotMatch(
    disabled,
    /#internal_click|#contact_click|#share|beginShare|\/docs/,
  );
  const script = assembleTracker(
    TRACKER_FRAGMENTS,
    ["internalLinks", "contactLinks", "shareTracking"],
    config,
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const events: Extract<CollectRecordV1, { kind: "event" }>[] = [];
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", async (r) => {
      const u = new URL(r.request().url());
      assert.equal(u.origin, "https://links-fixture.test");
      if (u.pathname === "/submit") {
        assert.equal((await r.request().allHeaders()).referer, undefined);
        events.push(...r.request().postDataJSON().records);
        return r.fulfill({ status: 204 });
      }
      if (u.pathname === "/script.js")
        return r.fulfill({ contentType: "text/javascript", body: script });
      return r.fulfill({
        contentType: "text/html",
        body: '<!doctype html><a id="doc" href="/docs?secret">doc</a><a id="mail" href="mailto:private@example.org">mail</a><button id="share" data-insightflare-share="native">share</button><button id="app">app</button><script>document.addEventListener("click",e=>e.preventDefault());app.onclick=()=>{const done=window.insightflare.beginShare("native");done?.("completed");done?.("failed")}</script><script src="/script.js?siteId=test"></script>',
      });
    });
    await page.goto("https://links-fixture.test/private?secret");
    await page.locator("#doc").evaluate((el) => (el as HTMLElement).click());
    await page.locator("#doc").press("Enter");
    await page.locator("#mail").click();
    await page.locator("#share").click();
    await page.locator("#app").click();
    await page.waitForFunction(
      () =>
        performance
          .getEntriesByType("resource")
          .filter((e) => e.name.endsWith("/submit")).length >= 5,
    );
    assert.deepEqual(
      events.map((e) => e.name),
      ["#internal_click", "#contact_click", "#share", "#share", "#share"],
    );
    assert.deepEqual(
      events.map((e) => e.properties.action),
      [undefined, undefined, "intent", "intent", "completed"],
    );
    assert.equal(events[0].properties.method, "keyboard");
    assert.doesNotMatch(
      JSON.stringify(events),
      /private@example|secret|\/private/,
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        records: events.length,
        privacy: "no hidden URL, address, query, or Referer",
        disabled: "no fragment/config",
        passed: true,
      }),
    );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

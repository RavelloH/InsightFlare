/** One isolated page and the actual assembled SDK. Intercept traffic in browser;
 * never read or modify the host clipboard, deploy anything or access production. */
import assert from "node:assert/strict";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import type { CollectRecordV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { chromium } from "@playwright/test";

async function main() {
  const origin = "https://form-copy-fixture.test";
  const code = assembleTracker(
    TRACKER_FRAGMENTS,
    ["formInteraction", "clipboard"],
    {
      site: "test",
      token: "fixture",
      hash: true,
      query: true,
      respectPrivacySignals: false,
      window: 30000,
      formInteraction: { rules: [{ key: "signup", type: "signup" }] },
      clipboard: { rules: [{ key: "sample", type: "code" }] },
    },
  );
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const events: Extract<CollectRecordV1, { kind: "event" }>[] = [];
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, origin, "unexpected network request");
      if (url.pathname === "/script.js") {
        await route.fulfill({ contentType: "text/javascript", body: code });
        return;
      }
      if (url.pathname === "/submit") {
        events.push(...route.request().postDataJSON().records);
        await route.fulfill({ status: 204 });
        return;
      }
      if (url.pathname === "/private-page") {
        await route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><form data-insightflare-form="signup"><input required name="private_field"><button type="submit">Submit</button></form><pre tabindex="0" data-insightflare-copy="sample">private selection text</pre><button id="copy" data-insightflare-copy="sample" data-insightflare-copy-app>Copy</button><script>document.addEventListener('copy',e=>e.preventDefault());document.querySelector('form').addEventListener('submit',e=>{e.preventDefault();const finish=window.insightflare.beginFormAttempt(e.target,e);finish('success');finish('failure');});</script><script src="/script.js?siteId=test"></script>`,
        });
        return;
      }
      await route.fulfill({ status: 404 });
    });
    await page.goto(
      origin + "/private-page?contact=private_query#private_fragment",
    );
    await page.getByRole("button", { name: "Submit" }).click();
    assert.equal(events.length, 0, "invalid HTML form must not emit");
    await page.locator("input").pressSequentially("private_value");
    await page.getByRole("button", { name: "Submit" }).click();
    await page.locator("pre").focus();
    // Browser creates trusted native copy from keyboard. The fixture cancels the default
    // clipboard write, demonstrating that native is only an attempt, not success.
    await page.locator("pre").press("Control+c");
    await page.waitForFunction(
      () =>
        performance
          .getEntriesByType("resource")
          .filter((e) => e.name.endsWith("/submit")).length >= 4,
    );
    assert.deepEqual(
      events.map((e) => e.name),
      ["#form_start", "#form_submit", "#form_submit", "#copy"],
    );
    assert.deepEqual(
      events.map((e) => [e.properties.method, e.properties.outcome]),
      [
        [undefined, undefined],
        ["native", "attempt"],
        ["app", "success"],
        ["native", undefined],
      ],
    );
    for (const e of events)
      assert.deepEqual(e.context, {
        hostname: "form-copy-fixture.test",
        pathname: "/__insightflare_path_withheld__",
      });
    assert.doesNotMatch(
      JSON.stringify(events),
      /private_(field|value|query|fragment)|private-page|selection text/,
    );
    await page
      .locator("pre")
      .evaluate((el) => el.dispatchEvent(new Event("copy", { bubbles: true })));
    await page.evaluate(() => {
      (
        window as Window & {
          insightflare?: { setMode: (v: "disabled") => void };
        }
      ).insightflare?.setMode("disabled");
    });
    await page.locator("pre").press("Control+c");
    await page.locator("input").press("a");
    await page.waitForTimeout(100);
    assert.equal(events.length, 4);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        count: events.length,
        events: events.map((e) => ({ name: e.name, properties: e.properties })),
        pageErrors: errors.length,
        payloadPrivacy: "verified",
        clipboardContentsRead: false,
        productionRequests: 0,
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

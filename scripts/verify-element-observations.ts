// Real trusted browser inputs against the exact assembled SDK. No production
// endpoints, cookies, Worker, or database. Run after pnpm run build:tracker-sdk.
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { chromium } from "@playwright/test";

async function main() {
  const markers = [{ key: "pro_cta", group: "plans" }, { key: "later" }];
  const config: RuntimeConfig = {
    site: "demo",
    token: "fixture",
    window: 60000,
    respectPrivacySignals: false,
    query: true,
    hash: true,
    elementClick: { markers },
    elementImpression: {
      markers,
      threshold: 50,
      minVisibleMs: 250,
      maxObserved: 10,
    },
  };
  const sizes: Record<string, { raw: number; gzip: number; brotli: number }> =
    {};
  for (const f of [
    [],
    ["elementClick"],
    ["elementImpression"],
    ["elementClick", "elementImpression"],
  ] as TrackerFeature[][]) {
    const script = assembleTracker(TRACKER_FRAGMENTS, f, config);
    sizes[f.join("+") || "none"] = {
      raw: Buffer.byteLength(script),
      gzip: gzipSync(script).length,
      brotli: brotliCompressSync(script).length,
    };
  }
  const script = assembleTracker(
    TRACKER_FRAGMENTS,
    ["elementClick", "elementImpression"],
    config,
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 800, height: 600 },
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const records: {
      name: string;
      properties: Record<string, unknown>;
      context: object;
    }[] = [];
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, "https://elements.test");
      if (url.pathname === "/submit") {
        records.push(...route.request().postDataJSON().records);
        return route.fulfill({ status: 204 });
      }
      if (url.pathname === "/script.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: script,
        });
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><meta charset=utf-8>
        <div data-insightflare-impression-root>
          <div style="height:1600px"></div><button id="cta" data-insightflare-click="pro_cta" data-insightflare-impression="pro_cta"><span>private fixture text</span></button>
          <div style="height:1600px"></div><button id="later" data-insightflare-impression="later">later</button><div style="height:800px"></div>
        </div><script src="/script.js?siteId=demo"></script>`,
      });
    });
    await page.goto(
      "https://elements.test/private-site?private-query=1#secret",
    );
    const cta = page.locator("#cta");
    await cta.evaluate((el) => (el as HTMLElement).click());
    await cta.locator("span").click();
    await cta.press("Enter");
    await page.waitForTimeout(600);
    assert.deepEqual(
      records
        .filter((r) => r.name === "#element_click")
        .map((r) => r.properties),
      ["pointer", "keyboard"].map((method) => ({
        elementKey: "pro_cta",
        group: "plans",
        elementType: "button",
        method,
      })),
    );
    const impressions = () =>
      records.filter((r) => r.name === "#element_impression");
    assert.equal(impressions().length, 1);
    assert.deepEqual(impressions()[0].properties, {
      elementKey: "pro_cta",
      group: "plans",
      visibleRatio: 100,
      threshold: 50,
      minVisibleMs: 250,
    });
    // Wait for a frame with the second target present, but revoke inside its dwell window.
    await page.locator("#later").scrollIntoViewIfNeeded();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await page.evaluate(() =>
      (
        window as unknown as { insightflare: { setMode: (s: string) => void } }
      ).insightflare.setMode("disabled"),
    );
    await page.waitForTimeout(400);
    assert.equal(impressions().length, 1);
    assert(
      records.every(
        (r) =>
          JSON.stringify(r.context) ===
          JSON.stringify({
            hostname: "elements.test",
            pathname: "/__insightflare_path_withheld__",
          }),
      ),
    );
    assert(
      !JSON.stringify(records).match(
        /private-query|secret|private-site|private fixture text/,
      ),
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify(
        {
          browser: browser.version(),
          events: records.map((r) => [r.name, r.properties]),
          sizes,
          errors,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

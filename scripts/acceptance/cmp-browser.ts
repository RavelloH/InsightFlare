/** Local Chromium only; intercepted transport, no CMP vendor or live site. */
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import type { InsightFlareClient } from "@insightflare/sdk-browser/client";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { chromium } from "@playwright/test";
const config = {
  site: "test-site",
  token: "test-token",
  window: 1000,
  respectPrivacySignals: false,
  query: false,
  hash: false,
  cmp: { provider: "explicit" as const, category: "analytics", timeoutMs: 1 },
  queue: { batch: 5, wait: 5000, max: 20, retries: 1 },
  deferred: { max: 5, ttl: 1000 },
};
const b = await chromium.launch({ headless: true });
try {
  const p = await b.newPage();
  const names: string[] = [];
  const off = assembleTracker(TRACKER_FRAGMENTS, ["queue", "deferred"], config);
  const on = assembleTracker(
    TRACKER_FRAGMENTS,
    ["queue", "deferred", "cmp"],
    config,
  );
  await p.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, "http://localhost:19734");
    if (url.pathname === "/submit") {
      names.push(
        ...route
          .request()
          .postDataJSON()
          .records.map((r: { name: string }) => r.name),
      );
      await route.fulfill({ status: 204 });
    } else if (url.pathname === "/sdk.js")
      await route.fulfill({ contentType: "text/javascript", body: on });
    else if (url.pathname === "/")
      await route.fulfill({
        contentType: "text/html",
        body: '<script src="/sdk.js"></script>',
      });
    else await route.abort();
  });
  await p.goto("http://localhost:19734/");
  const results = await p.evaluate(() => {
    const a = Reflect.get(window, "insightflare") as InsightFlareClient;
    const unknown = a.track("unknown");
    a.setAnalyticsConsent!("analytics", "granted");
    const queued = a.track("discard");
    a.setAnalyticsConsent!("analytics", "denied");
    const denied = a.track("denied");
    a.setAnalyticsConsent!("analytics", "granted");
    const active = a.track("active");
    a.flush();
    return { unknown, queued, denied, active };
  });
  await p
    .waitForRequest((r) => r.url().endsWith("/submit"), { timeout: 250 })
    .catch(() => undefined);
  assert.deepEqual(results, {
    unknown: false,
    queued: true,
    denied: false,
    active: true,
  });
  assert.deepEqual(names, ["active"]);
  assert(!off.includes("setAnalyticsConsent"));
  const sizes = (s: string) => [
    Buffer.byteLength(s),
    gzipSync(s).length,
    brotliCompressSync(s).length,
  ];
  console.log(
    JSON.stringify({
      chromium: b.version(),
      names,
      results,
      off: sizes(off),
      on: sizes(on),
    }),
  );
} finally {
  await b.close();
}

/** Local-only Chromium smoke. Transport intercepted in memory; no real collector. */
import assert from "node:assert/strict";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { chromium } from "@playwright/test";
const config = {
  site: "mapping",
  token: "synthetic",
  query: false,
  hash: false,
  window: 1000,
  respectPrivacySignals: false,
  dataLayer: {
    maxPerMinute: 10,
    rules: [
      {
        source: "sign_up",
        target: "signup_intent",
        fields: [
          {
            from: "method",
            to: "method",
            type: "enum" as const,
            values: ["email"],
          },
        ],
      },
    ],
  },
  commerce: {
    maxPerMinute: 10,
    itemKeys: [],
    categories: [],
    quoteCurrency: "JPY",
    targets: { begin_checkout: "checkout_intent" },
  },
};
const on = assembleTracker(
  TRACKER_FRAGMENTS,
  ["dataLayer", "commerce"],
  config,
);
const browser = await chromium.launch();
try {
  const p = await browser.newPage(),
    rows: Array<{
      name: string;
      bridge: string;
      identity: unknown;
      properties: unknown;
    }> = [];
  await p.route("**/*", async (r) => {
    const { origin, pathname } = new URL(r.request().url());
    assert.equal(origin, "http://localhost:19548");
    if (pathname === "/submit") {
      assert.equal(r.request().headers().referer, undefined);
      rows.push(...r.request().postDataJSON().records);
      return r.fulfill({ status: 204 });
    }
    if (pathname === "/script.js")
      return r.fulfill({ contentType: "application/javascript", body: on });
    if (pathname === "/private-page")
      return r.fulfill({
        contentType: "text/html",
        body: '<!doctype html><script>window.dataLayer=[{event:"sign_up"}];window.originalPush=window.dataLayer.push</script><script src="/script.js?siteId=mapping"></script>',
      });
    return r.abort();
  });
  await p.goto("http://localhost:19548/private-page?token=secret");
  await p.evaluate(() => {
    const a = Reflect.get(window, "insightflare"),
      layer = Reflect.get(window, "dataLayer");
    if (layer.push !== Reflect.get(window, "originalPush"))
      throw Error("third-party push mutated");
    const obj = { method: "email", private: "secret" };
    if (!a.reportDataLayer("sign_up", obj) || a.reportDataLayer("sign_up", obj))
      throw Error("dedup");
    if (
      !a.reportCommerce("begin_checkout", {
        currency: "JPY",
        quotedValueMinor: 250,
        itemCount: 2,
        orderId: "secret",
      })
    )
      throw Error("quote");
    a.setMode("disabled");
    if (a.reportCommerce("begin_checkout", {})) throw Error("revoked");
  });
  await p.waitForFunction(
    () =>
      performance
        .getEntriesByType("resource")
        .filter((e) => e.name.endsWith("/submit")).length >= 2,
  );
  assert.equal(rows.length, 2);
  rows.sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(
    rows.map((r) => [r.name, r.bridge, r.properties]),
    [
      [
        "checkout_intent",
        "commerce",
        { currency: "JPY", quotedValueMinor: 250, itemCount: 2 },
      ],
      ["signup_intent", "dataLayer", { method: "email" }],
    ],
  );
  for (const row of rows)
    assert.deepEqual(row.identity, { kind: "standalone" });
  assert.doesNotMatch(JSON.stringify(rows), /private-page|secret|orderId/);
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      accepted: rows.length,
      referrer: "absent",
      historyReplay: 0,
    }),
  );
} finally {
  await browser.close();
}

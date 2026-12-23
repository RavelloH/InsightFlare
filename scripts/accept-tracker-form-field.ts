import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import type { CollectEventV1 } from "@insightflare/sdk-core/collect-batch-v1";
import { chromium } from "@playwright/test";
const cfg = {
  site: "test",
  token: "fixture",
  query: true,
  hash: true,
  window: 30000,
  respectPrivacySignals: false,
  formField: {
    rules: [
      { formKey: "preferences", key: "topic", type: "text", valid: true },
      { formKey: "preferences", key: "private", type: "text" },
    ],
  },
};
async function main() {
  const on = assembleTracker(TRACKER_FRAGMENTS, ["formField"], cfg),
    off = assembleTracker(TRACKER_FRAGMENTS, [], cfg);
  assert(
    !off.includes("data-insightflare-field") && !off.includes("preferences"),
  );
  const bytes = (s: string) => [
    Buffer.byteLength(s),
    gzipSync(s).length,
    brotliCompressSync(s).length,
  ];
  const b = await chromium.launch({ headless: true });
  try {
    const p = await b.newPage(),
      rows: CollectEventV1[] = [],
      errs: string[] = [];
    p.on("pageerror", (e) => errs.push(e.message));
    await p.route("**/*", async (r) => {
      const u = new URL(r.request().url());
      assert.equal(u.origin, "https://form.test");
      if (u.pathname === "/submit") {
        assert.equal(r.request().headers()["referer"], undefined);
        rows.push(...r.request().postDataJSON().records);
        await r.fulfill({ status: 204 });
      } else if (u.pathname === "/script.js")
        await r.fulfill({ contentType: "text/javascript", body: on });
      else
        await r.fulfill({
          contentType: "text/html",
          body: '<form data-insightflare-form="preferences" onsubmit="event.preventDefault()"><input data-insightflare-field="topic" data-insightflare-valid="true"><input type="password" data-insightflare-field="private"><button>Save</button></form><script src="/script.js?siteId=test"></script>',
        });
    });
    await p.goto("https://form.test/secret-location?private=data");
    await p.locator("input").first().fill("SECRET INPUT");
    await p.locator("input").last().fill("SECRET PASSWORD");
    assert.equal(rows.length, 0);
    const emitted = p.waitForResponse(
      (r) => new URL(r.url()).pathname === "/submit",
    );
    await p.locator("button").click();
    await emitted;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "#form_field");
    assert.equal(rows[0].properties.fieldKey, "topic");
    assert.equal(rows[0].properties.changed, true);
    assert.equal(rows[0].properties.valid, true);
    assert.doesNotMatch(
      JSON.stringify(rows),
      /SECRET|secret-location|PASSWORD|private/,
    );
    assert.deepEqual(errs, []);
    console.log(
      JSON.stringify({
        browser: b.version(),
        count: rows.length,
        scriptBytes: { off: bytes(off), on: bytes(on) },
        noReferrer: true,
      }),
    );
  } finally {
    await b.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

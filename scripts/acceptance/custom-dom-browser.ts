/** Headless, local-only browser acceptance. All requests fulfilled in memory. */
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { chromium } from "@playwright/test";
const customDom = {
  maxPerMinute: 4,
  rules: [
    {
      source: "if:analytics:article_bookmark",
      target: "article_bookmark",
      fields: [
        {
          from: "state",
          to: "state",
          type: "enum" as const,
          values: ["added", "removed"],
        },
      ],
      fixed: { area: "docs" },
    },
  ],
};
const config = {
  site: "local",
  token: "synthetic",
  query: false,
  hash: false,
  respectPrivacySignals: false,
  window: 3000,
  customDom,
};
const code = assembleTracker(TRACKER_FRAGMENTS, ["customDom"], config),
  off = assembleTracker(TRACKER_FRAGMENTS, [], config);
assert(!off.includes("if:analytics:article_bookmark"));
const browser = await chromium.launch();
try {
  const p = await browser.newPage(),
    rows: { bridge: string; name: string; properties: unknown }[] = [];
  await p.route("**/*", (r) => {
    const u = new URL(r.request().url());
    assert.equal(u.origin, "http://localhost:19582");
    if (u.pathname === "/submit") {
      assert.equal(r.request().headers().referer, undefined);
      rows.push(...r.request().postDataJSON().records);
      return r.fulfill({ status: 204 });
    }
    if (u.pathname === "/script.js")
      return r.fulfill({ contentType: "application/javascript", body: code });
    if (u.pathname === "/secret")
      return r.fulfill({
        contentType: "text/html",
        body: '<script src="/script.js?siteId=local"></script><button id="app">Private content</button>',
      });
    return r.abort();
  });
  await p.goto("http://localhost:19582/secret?private=username");
  await p.evaluate(
    `(()=>{const el=document.querySelector("button"),a=Reflect.get(window,"insightflare"),fire=(name,detail)=>el.dispatchEvent(new CustomEvent(name,{detail,bubbles:true}));const on="if:analytics:article_bookmark";fire("unconfigured",{});fire(on,el);let reads=0;const detail={state:"added",privateToken:"secret",get never(){reads++;throw Error("unlisted getter")}};const ev=new CustomEvent(on,{detail,bubbles:true});Object.defineProperty(ev,"detail",{get(){throw Error("unexpected shadow access")}});el.dispatchEvent(ev);el.dispatchEvent(ev);a.setMode("disabled");fire(on,detail);a.setMode("active");fire(on,{state:"removed"});if(reads)throw Error("accessed extra fields");})()`,
  );
  await p.waitForFunction(
    () =>
      performance
        .getEntriesByType("resource")
        .filter((e) => e.name.endsWith("/submit")).length >= 2,
  );
  assert.deepEqual(
    rows.map((r) => [r.bridge, r.name, r.properties]),
    [
      ["customDom", "article_bookmark", { area: "docs", state: "added" }],
      ["customDom", "article_bookmark", { area: "docs", state: "removed" }],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(rows),
    /secret|Private content|username|privateToken/,
  );
  const size = (s: string) => [
    Buffer.byteLength(s),
    gzipSync(s, { level: 9 }).length,
    brotliCompressSync(s).length,
  ];
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      received: rows.length,
      referer: false,
      off: size(off),
      on: size(code),
    }),
  );
} finally {
  await browser.close();
}

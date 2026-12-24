import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = require(
  require.resolve("miniflare", {
    paths: [dirname(require.resolve("wrangler"))],
  }),
);
const html =
  '<html lang="en"><head><base href="/assets/"><title>Actual &amp; title</title><meta property="og:description" content="description &copy;"><link rel="apple-touch-icon" href="/touch.png"><link rel="shortcut icon" href="favicon.svg?x=1&amp;y=2"><link rel="canonical" href="../home"></head><body><h1>Heading &#x4e2d;</h1></body></html>';
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
import {rewriteMetadata,siteMetadataRuntimeEnabled,handleSiteMetaRequest} from "./src/lib/edge/resources/site-meta";
export default {async fetch(req) {
  const html = ${JSON.stringify(html)};
  if(new URL(req.url).pathname === "/parse"){
    return Response.json({enabled:siteMetadataRuntimeEnabled(),parsed:await rewriteMetadata(html,"https://example.com/redirected/path")});
  }
  if(new URL(req.url).pathname === "/seed-legacy-cache"){
    const key=new URL("/__insightflare_internal/site-meta/v3",req.url);
    key.searchParams.set("url","https://example.com/");
    await caches.default.put(new Request(key),Response.json({error:"Unable to fetch metadata"},{headers:{"cache-control":"public, max-age=3600"}}));
    return new Response("seeded");
  }
  return handleSiteMetaRequest(req);
}}`,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  external: ["node:*"],
  define: { "import.meta.env.VITE_DEMO_MODE": '"0"' },
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    workers: [
      {
        name: "metadata",
        modules: true,
        script: bundle.outputFiles[0].text,
        compatibilityDate: "2026-03-01",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        outboundService: "upstream",
      },
      {
        name: "upstream",
        modules: true,
        compatibilityDate: "2026-03-01",
        script: `export default {fetch(req) {
          if(!/InsightFlare/.test(req.headers.get("user-agent")||"")) return new Response("who is asking",{status:403});
          if(req.url==="https://refusing.com/") return (globalThis.asked=(globalThis.asked||0)+1)===1 ? new Response("denied",{status:403,headers:{"content-type":"text/html"}}) : new Response(null,{status:302,headers:{location:"https://example.com/redirected/path"}});
          if(req.url==="https://example.com/") return new Response(null,{status:302,headers:{location:"/redirected/path"}});
          if(req.url==="https://example.com/redirected/path") return new Response(${JSON.stringify(html)},{headers:{"content-type":"text/html"}});
          return new Response("unexpected upstream",{status:404});
        }}`,
      },
    ],
  }),
);
try {
  const response = await mf.dispatchFetch("https://app.example.com/parse");
  assert.equal(response.status, 200);
  const { enabled, parsed } = await response.json();
  assert.equal(enabled, true);
  assert.equal(parsed.icon, "https://example.com/assets/favicon.svg?x=1&y=2");
  assert.equal(parsed.canonicalUrl, "https://example.com/home");
  assert.equal(parsed.title, "Actual & title");
  assert.equal(parsed.description, "description ©");
  assert.equal(parsed.h1, "Heading 中");
  assert.equal(parsed.language, "en");
  const seeded = await mf.dispatchFetch(
    "https://app.example.com/seed-legacy-cache",
  );
  assert.equal(seeded.status, 200);
  const result = await mf.dispatchFetch(
    "https://app.example.com/api/private/resources/site-meta?url=https%3A%2F%2Fexample.com&fields=icon,finalUrl",
  );
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    ok: true,
    data: {
      icon: parsed.icon,
      finalUrl: "https://example.com/redirected/path",
    },
  });
  // The site would answer a second request, so the second result is cached.
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await mf.dispatchFetch(
      "https://app.example.com/api/private/resources/site-meta?url=https%3A%2F%2Frefusing.com&fields=icon",
    );
    assert.equal(refused.status, 200);
    assert.deepEqual(await refused.json(), { ok: true, data: { icon: null } });
  }
  console.log("Site metadata Worker runtime smoke PASS");
} finally {
  await mf.dispose();
}

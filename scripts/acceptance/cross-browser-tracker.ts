/** Explicit opt-in native SDK smoke using only compatible installed browsers.
 * pnpm exec tsx scripts/acceptance/cross-browser-tracker.ts [--driver-core=PATH] [--run]
 * Run build:tracker-sdk first. Without --run, only probe installed binaries. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { CollectEventV1 } from "@insightflare/sdk-core/collect-batch-v1";
import type { BrowserType, Page } from "@playwright/test";

const engines = ["firefox", "webkit"] as const;
type Engine = (typeof engines)[number];
const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const driverArg = argv.find((arg) => arg.startsWith("--driver-core="));
const run = argv.includes("--run");
const driverPath = driverArg
  ? resolve(driverArg.slice("--driver-core=".length))
  : "@playwright/test";
const driver = require(driverPath) as Record<Engine, BrowserType>;
const driverVersion = (
  require(driverPath + "/package.json") as { version: string }
).version;

const features = [
  "internalLinks",
  "formField",
  "htmlMedia",
  "cmp",
  "deferred",
  "queue",
] as const satisfies readonly TrackerFeature[];
const config: RuntimeConfig = {
  site: "fixture",
  token: "fixture",
  query: true,
  hash: true,
  window: 30000,
  respectPrivacySignals: false,
  internalLinks: { paths: ["/docs"], hosts: [], keys: [] },
  formField: {
    rules: [
      { formKey: "profile", key: "topic", type: "text", valid: true },
      { formKey: "profile", key: "password", type: "text" },
    ],
  },
  htmlMedia: {
    mediaKeys: ["sample_audio"],
    mediaTypes: ["audio"],
    milestones: [25, 50, 75, 100],
    reportPause: false,
  },
  cmp: { provider: "explicit", category: "analytics", timeoutMs: 3000 },
  deferred: { max: 10, ttl: 10000 },
  queue: { batch: 10, wait: 10000, retries: 1, max: 30 },
};
const script = assembleTracker(TRACKER_FRAGMENTS, features, config);
const off = assembleTracker(TRACKER_FRAGMENTS, [], {
  ...config,
  queue: undefined,
  deferred: undefined,
});
assert.doesNotMatch(
  off,
  /#internal_click|#form_field|#media_start|setAnalyticsConsent|sample_audio/,
);

const samples = 8000 * 2;
const wave = Buffer.alloc(44 + 2 * samples);
wave.write("RIFF");
wave.writeUInt32LE(wave.length - 8, 4);
wave.write("WAVEfmt ", 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(8000, 24);
wave.writeUInt32LE(16000, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write("data", 36);
wave.writeUInt32LE(samples * 2, 40);

const pageHtml = `<!doctype html><meta charset="utf-8"><title>fixture_private_title</title>
<script src="/script.js?siteId=fixture"></script>
<a id="doc" href="/docs?fixture_private_target=1">Open docs</a>
<div data-insightflare-private><a id="private-link" href="/docs">Private link</a></div>
<form data-insightflare-form="profile">
<input id="topic" data-insightflare-field="topic" data-insightflare-valid="true">
<input id="password" type="password" data-insightflare-field="password">
<button id="save">Save</button>
</form>
<button id="play">Play native audio</button>
<audio id="player" data-insightflare-media-key="sample_audio" title="fixture_private_media" preload="none" src="/fixture_private_audio.wav?fixture_private_query=1"></audio>
<script>
document.querySelector("form").onsubmit=e=>e.preventDefault();
for(const a of document.querySelectorAll("a"))a.onclick=e=>e.preventDefault();
document.querySelector("#play").onclick=()=>document.querySelector("#player").play().catch(e=>document.body.dataset.playError=e.name);
</script>`;

async function attachFixture() {
  const events: CollectEventV1[] = [];
  const failures: string[] = [];
  const server = createServer((req, res) => {
    const handleRequest = async () => {
      const url = new URL(req.url ?? "/", "http://fixture.test");
      if (url.pathname === "/submit") {
        assert.equal(req.method, "POST");
        assert.equal(req.headers.referer, undefined);
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const text = Buffer.concat(chunks).toString("utf8");
        assert.doesNotMatch(text, /fixture_private|\/fixture-page|[?]fixture/);
        const parsed = JSON.parse(text) as { records: CollectEventV1[] };
        for (const entry of parsed.records) {
          assert.equal(entry.kind, "event");
          assert.deepEqual(entry.context, {
            hostname: "127.0.0.1",
            pathname: "/__insightflare_path_withheld__",
          });
          assert.deepEqual(entry.identity, { kind: "standalone" });
          events.push(entry);
        }
        res.writeHead(204).end();
      } else if (url.pathname === "/script.js") {
        res
          .writeHead(200, { "content-type": "application/javascript" })
          .end(script);
      } else if (url.pathname === "/fixture_private_audio.wav") {
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
        const first = range ? Number(range[1]) : 0;
        const last = range?.[2]
          ? Math.min(Number(range[2]), wave.length - 1)
          : wave.length - 1;
        if (first > last) {
          res
            .writeHead(416, { "content-range": `bytes */${wave.length}` })
            .end();
          return;
        }
        const body = wave.subarray(first, last + 1);
        res
          .writeHead(range ? 206 : 200, {
            "content-type": "audio/wav",
            "accept-ranges": "bytes",
            "content-length": String(body.length),
            ...(range
              ? { "content-range": `bytes ${first}-${last}/${wave.length}` }
              : {}),
          })
          .end(req.method === "HEAD" ? undefined : body);
      } else if (url.pathname === "/fixture-page") {
        res.writeHead(200, { "content-type": "text/html" }).end(pageHtml);
      } else res.writeHead(404).end();
    };
    void handleRequest().catch((error: unknown) => {
      failures.push(String(error));
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    events,
    failures,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r, j) =>
        server.close((error) => (error ? j(error) : r())),
      );
    },
  };
}
type FixtureWindow = Window & {
  insightflare: {
    flush(): void;
    setAnalyticsConsent(category: string, state: "granted" | "denied"): void;
  };
};
const setConsent = (page: Page, state: "granted" | "denied") =>
  page.evaluate(
    (s) =>
      (window as unknown as FixtureWindow).insightflare.setAnalyticsConsent(
        "analytics",
        s,
      ),
    state,
  );
const flush = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as FixtureWindow).insightflare.flush(),
  );
async function reaches(check: () => boolean, description: string) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await delay(30);
  assert(check(), description);
}

async function smoke(engine: Engine) {
  const browser = await driver[engine].launch({ headless: true });
  try {
    const fixture = await attachFixture();
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (r) =>
        new URL(r.request().url()).origin === fixture.origin
          ? r.continue()
          : r.abort(),
      );
      await page.goto(
        fixture.origin +
          "/fixture-page?fixture_private_source=1#fixture_private_fragment",
      );
      await page.locator("#doc").press("Enter");
      await flush(page);
      assert.equal(
        fixture.events.length,
        0,
        "unknown CMP must neither send nor retain this click",
      );
      await setConsent(page, "granted");
      await page.locator("#private-link").press("Enter");
      await page
        .locator("#doc")
        .evaluate((element) => (element as HTMLElement).click());
      await page.locator("#doc").press("Enter");
      await page
        .locator("#doc")
        .evaluate((element) =>
          element.addEventListener(
            "keydown",
            (event) => event.preventDefault(),
            { once: true },
          ),
        );
      await page.locator("#doc").press("Enter");
      await page.locator("#doc").click();
      await page.locator("#topic").pressSequentially("fixture_private_typed");
      await page
        .locator("#password")
        .pressSequentially("fixture_private_password");
      await page.locator("#save").click();
      await flush(page);
      await reaches(
        () => fixture.events.length >= 3,
        "expected three consented native observations",
      );
      assert.deepEqual(
        fixture.events.map((e) => e.name),
        ["#internal_click", "#internal_click", "#form_field"],
      );
      assert.deepEqual(fixture.events[0].properties, {
        path: "/docs",
        method: "keyboard",
        target: "same_tab",
      });
      assert.equal(fixture.events[1].properties.method, "link");
      assert.equal(fixture.events[2].properties.fieldKey, "topic");
      assert.equal(fixture.events[2].properties.changed, true);
      assert.equal(fixture.events[2].properties.valid, true);
      await page.locator("#doc").press("Enter"); // queued solely in the old consent generation
      await setConsent(page, "denied");
      await flush(page);
      await page.locator("#doc").press("Enter");
      await setConsent(page, "granted");
      await flush(page);
      await delay(180);
      assert.equal(
        fixture.events.length,
        3,
        "no queued or denied click replayed",
      );
      const audioSupport = await page
        .locator("#player")
        .evaluate((el) => (el as HTMLAudioElement).canPlayType("audio/wav"));
      let audio: unknown = {
        status: "unavailable",
        reason: "engine declined audio/wav",
      };
      if (audioSupport) {
        await page.locator("#play").click();
        await page.waitForFunction(
          () => {
            const media = document.querySelector<HTMLAudioElement>("#player");
            return (
              media?.ended || media?.error || document.body.dataset.playError
            );
          },
          undefined,
          { timeout: 8000 },
        );
        const outcome = await page.locator("#player").evaluate((el) => {
          const media = el as HTMLAudioElement;
          return {
            ended: media.ended,
            mediaError: media.error?.code,
            playError: document.body.dataset.playError,
          };
        });
        assert(outcome.ended, JSON.stringify(outcome));
        await flush(page);
        await reaches(
          () => fixture.events.some((e) => e.name === "#media_end"),
          "expected end observation",
        );
        const native = fixture.events.slice(3);
        assert.equal(native[0]?.name, "#media_start");
        assert.equal(native.at(-1)?.name, "#media_end");
        assert(
          native.every(
            (e) =>
              e.properties.provider === "html5" &&
              e.properties.mediaKey === "sample_audio",
          ),
        );
        audio = { status: "passed", events: native.map((e) => e.name) };
      }
      assert.deepEqual(fixture.failures, []);
      assert.deepEqual(errors, []);
      return {
        engine,
        version: browser.version(),
        driverVersion,
        status: "passed",
        typedRecords: fixture.events.map((e) => e.name),
        linkMethods: fixture.events
          .filter((e) => e.name === "#internal_click")
          .map((e) => e.properties.method),
        cmpRevoke: "passed",
        referer: "absent",
        audio,
        notTested: ["native WebMCP", "vendors", "Safari product"],
      };
    } finally {
      await fixture.close();
    }
  } finally {
    await browser.close();
  }
}
async function main() {
  let passed = 0,
    failed = 0;
  for (const engine of engines) {
    const installed = existsSync(driver[engine].executablePath());
    if (!installed || !run) {
      console.log(
        JSON.stringify({
          engine,
          driverVersion,
          status: installed ? "ready" : "unavailable",
          reason: installed
            ? "probe only"
            : "matching installed executable not found",
        }),
      );
      continue;
    }
    try {
      console.log(JSON.stringify(await smoke(engine)));
      passed++;
    } catch (error) {
      console.error(
        JSON.stringify({
          engine,
          driverVersion,
          status: "failed",
          reason: String(error),
        }),
      );
      failed++;
    }
  }
  if (run && (!passed || failed)) process.exitCode = 1;
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

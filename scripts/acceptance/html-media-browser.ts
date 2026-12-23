/** Local smoke of Chromium's real HTMLMediaElement; network stays in Playwright. */
import assert from "node:assert/strict";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { chromium } from "@playwright/test";

const neutral = {
  site: "test-site",
  token: "stub",
  query: false,
  hash: false,
  window: 1000,
  respectPrivacySignals: false,
};
const off = assembleTracker(TRACKER_FRAGMENTS, [], neutral);
const on = assembleTracker(TRACKER_FRAGMENTS, ["htmlMedia"], {
  ...neutral,
  htmlMedia: {
    mediaKeys: ["sample_audio"],
    mediaTypes: ["audio"],
    milestones: [25, 50, 75, 100],
    reportPause: true,
  },
});
const size = (s: string) => [
  Buffer.byteLength(s),
  gzipSync(s).length,
  brotliCompressSync(s).length,
];
assert.doesNotMatch(off, /data-insightflare-media-key|#media_start/);

// PCM silence: decoder uses actual media data and emits native timing events.
const samples = 8000 * 3;
const wav = Buffer.alloc(44 + samples * 2);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(samples * 2, 40);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const submit: Record<string, unknown>[] = [];
  const asyncErrors: string[] = [];
  page.on("pageerror", (err) => asyncErrors.push(err.message));
  await page.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    assert.equal(u.origin, "http://localhost:19518");
    if (u.pathname === "/submit") {
      assert.equal((await req.allHeaders()).referer, undefined);
      submit.push(...req.postDataJSON().records);
      await route.fulfill({ status: 204 });
      return;
    }
    if (u.pathname === "/script.js") {
      await route.fulfill({ body: on, contentType: "application/javascript" });
      return;
    }
    if (u.pathname === "/media-private.wav") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers().range ?? "");
      const start = range ? Number(range[1]) : 0,
        end = range?.[2]
          ? Math.min(Number(range[2]), wav.length - 1)
          : wav.length - 1;
      const body = wav.subarray(start, end + 1);
      await route.fulfill({
        status: range ? 206 : 200,
        body,
        contentType: "audio/wav",
        headers: {
          "accept-ranges": "bytes",
          "content-length": String(body.length),
          ...(range
            ? { "content-range": `bytes ${start}-${end}/${wav.length}` }
            : {}),
        },
      });
      return;
    }
    if (u.pathname === "/hidden-page") {
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
<script src="/script.js?siteId=test-site"></script>
<button id="go">Play</button><audio id="player" title="invisible title" data-insightflare-media-key="sample_audio" src="/media-private.wav?secret=42"></audio>
<script>
  document.querySelector('#go').onclick=()=>document.querySelector("#player").play();
</script>`,
      });
      return;
    }
    await route.abort();
  });
  await page.goto("http://localhost:19518/hidden-page?user=xyz#private");
  await page.locator("#go").click();
  await page.waitForFunction(
    () => document.querySelector<HTMLMediaElement>("#player")?.ended,
    {},
    { timeout: 9_000 },
  );
  await page.waitForTimeout(250);
  const presentation = submit.map((r) => [
    r.name,
    (r.properties as Record<string, unknown>).milestone ?? null,
  ]);
  assert.deepEqual(asyncErrors, []);
  assert.deepEqual(presentation, [
    ["#media_start", null],
    ["#media_progress", 25],
    ["#media_progress", 50],
    ["#media_progress", 75],
    ["#media_progress", 100],
    ["#media_end", null],
  ]);
  const offset = submit.length;
  await page.locator("#go").click();
  await page.waitForFunction(() => {
    const player = document.querySelector<HTMLMediaElement>("#player");
    return (
      player &&
      !player.paused &&
      player.currentTime > 0.05 &&
      player.currentTime < 0.4
    );
  });
  const actualSeek = await page.evaluate(async () => {
    const p = document.querySelector<HTMLMediaElement>("#player")!;
    await new Promise<void>((resolve) => {
      p.addEventListener("seeked", () => resolve(), { once: true });
      p.currentTime = 2.55;
    });
    return p.currentTime;
  });
  assert(
    actualSeek >= 2.54 && actualSeek < 2.9,
    `Chromium did not actually seek to 2.55: ${actualSeek}`,
  );
  await page.waitForFunction(
    () => document.querySelector<HTMLMediaElement>("#player")?.ended,
    {},
    { timeout: 9_000 },
  );
  await page.waitForTimeout(250);
  const seek = submit
    .slice(offset)
    .map((r) => [
      r.name,
      (r.properties as Record<string, unknown>).milestone ?? null,
    ]);
  assert.deepEqual(seek[0], ["#media_start", null]);
  assert.deepEqual(seek[seek.length - 1], ["#media_end", null]);
  assert(
    seek.every(([, m]) => m === null || m === 100),
    JSON.stringify(seek),
  );
  assert.doesNotMatch(
    JSON.stringify(submit),
    /hidden-page|private|user=xyz|secret|invisible title/,
  );
  assert(
    submit.every((r) => JSON.stringify(r.identity) === '{"kind":"standalone"}'),
  );
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        presentation,
        seek,
        bytes: { off: size(off), on: size(on) },
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}

import { writeFile } from "node:fs/promises";

import type { InsightFlareClient } from "@insightflare/sdk-browser/client";
import {
  DEFAULT_COMMERCE,
  DEFAULT_DATA_LAYER,
} from "@insightflare/sdk-config/layer-plugins";
import {
  DEFAULT_ANCHOR,
  DEFAULT_CONTACT_LINKS,
  DEFAULT_FILE_DOWNLOADS,
  DEFAULT_INTERNAL_LINKS,
  DEFAULT_OUTBOUND,
  DEFAULT_SHARE_TRACKING,
} from "@insightflare/sdk-config/link-plugins";
import { DEFAULT_HTML_MEDIA } from "@insightflare/sdk-config/media";
import { DEFAULT_ELEMENT_CLICK } from "@insightflare/sdk-config/page-plugins";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { expect, type Page, type Request, test } from "@playwright/test";

import type { EventRecordDetailData } from "../../src/lib/dashboard-api/contract/types/events";
import { apiRequest } from "../support/api";
import { verifySystemEventDetail } from "../support/browser";
import { expectCardText } from "../support/dashboard-card";
import type { E2eContext } from "../support/flow-context";
import {
  createSites,
  openFixture,
  reportedEvents,
  savePlugins,
  type Selection,
  type WireEvent,
  withRealTime,
} from "../support/plugin-site";

const CANARY = "neverCollectCanary";
const YOUTUBE = "https://www.youtube.com/embed/jNQXAC9IVRw";
const VIMEO = "https://player.vimeo.com/video/824804225";

/** Every plugin that records something, set up as after switching it on. Only
 * the waiting times are shorter. */
export const capturePlugins = {
  outbound: DEFAULT_OUTBOUND,
  internalLinks: DEFAULT_INTERNAL_LINKS,
  fileDownloads: DEFAULT_FILE_DOWNLOADS,
  contactLinks: DEFAULT_CONTACT_LINKS,
  shareTracking: DEFAULT_SHARE_TRACKING,
  anchorNavigation: DEFAULT_ANCHOR,
  elementClick: DEFAULT_ELEMENT_CLICK,
  elementImpression: { selectors: [], threshold: 50, minVisibleMs: 100 },
  engagement: { idleTimeoutMs: 5000, minSegmentMs: 100 },
  notFound: { paths: [] },
  uiInteraction: { recordText: true },
  clipboard: { recordText: true },
  siteSearch: DEFAULT_SITE_SEARCH,
  formInteraction: true,
  formField: { excludeFields: [] },
  fileSelection: { recordSize: true },
  printTracking: true,
  networkConnectivity: { minOfflineMs: 0 },
  htmlMedia: DEFAULT_HTML_MEDIA,
  youtube: true,
  vimeo: true,
  dataLayer: DEFAULT_DATA_LAYER,
  commerce: DEFAULT_COMMERCE,
  customDom: {
    rules: [
      {
        source: "if:analytics:bookmark",
        target: "bookmark",
        fields: [{ from: "topic", to: "topic", type: "string" }],
        fixed: { placement: "article" },
      },
    ],
  },
  pwa: true,
  webMcp: {
    toolKeys: ["lookup"],
    recordErrors: true,
    maxConcurrent: 2,
    maxPerMinute: 5,
  },
} satisfies Selection;

function silence(seconds: number) {
  const rate = 8000;
  const wav = Buffer.alloc(44 + seconds * rate, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(seconds * rate, 40);
  return "data:audio/wav;base64," + wav.toString("base64");
}

/** Sends the messages of the real player for a video that is played in full. */
const player = (messages: [object, object, object]) => `<!doctype html><script>
  addEventListener("message", (event) => {
    if (event.data !== "play") return;
    const say = (data) => parent.postMessage(JSON.stringify(data), "*");
    const [start, later, end] = ${JSON.stringify(messages)};
    say(start);
    setTimeout(() => { say(later); say(end); }, 1000);
  });
</script>`;
const youtube = (info: object) => ({ event: "infoDelivery", info });
const video = { video_id: "jNQXAC9IVRw", title: "Me at the zoo" };
const players = {
  [YOUTUBE]: player([
    youtube({
      playerState: 1,
      currentTime: 0,
      duration: 1,
      videoData: video,
    }),
    youtube({ currentTime: 1 }),
    youtube({ playerState: 0, currentTime: 1 }),
  ]),
  [VIMEO]: player([
    { event: "playing", data: { seconds: 0, duration: 1 } },
    { event: "timeupdate", data: { seconds: 1, duration: 1 } },
    { event: "ended", data: { seconds: 1, duration: 1 } },
  ]),
};

const page = (siteId: string) => `<!doctype html><meta charset="utf-8">
  <title>Fixture</title>
  <script>dataLayer = [{ event: "page_ready", section: "docs", user_id: "${CANARY}" }];</script>
  <script src="/script.js?siteId=${encodeURIComponent(siteId)}"></script>
  <section data-insightflare-impression="hero">Hero</section>
  <p>
    <a id="internal" href="/guide?token=${CANARY}">Read the guide</a>
    <a id="file" href="/files/report.pdf?token=${CANARY}">Report</a>
    <a id="contact" href="mailto:${CANARY}@example.test">Write to us</a>
    <a id="share" href="https://x.com/intent/post?text=${CANARY}">Share</a>
    <a id="outside" href="https://docs.example.test/start?token=${CANARY}">Docs</a>
    <a id="hidden-link" data-insightflare-ignore href="/${CANARY}">Private</a>
    <a id="section" href="#install">Install</a>
  </p>
  <button id="buy">Buy now</button>
  <details><summary id="faq">Shipping</summary>Two days</details>
  <pre id="install">pnpm add insightflare</pre>
  <form id="contact-form" action="/contact?token=${CANARY}">
    <label>Topic <input name="topic"></label>
    <label>Password <input name="password" type="password"></label>
    <label>Attachment <input name="attachment" type="file"></label>
    <button type="submit">Send</button>
  </form>
  <audio id="audio" title="Silence" src="${silence(1)}"></audio>
  <iframe data-insightflare-name="zoo" src="${YOUTUBE}?enablejsapi=1"></iframe>
  <iframe src="${VIMEO}?h=${CANARY}"></iframe>
  <script>
    for (const link of document.querySelectorAll("a:not(#section)"))
      link.addEventListener("click", (event) => event.preventDefault());
    document.querySelector("form").addEventListener("submit", (event) => {
      event.preventDefault();
      insightflare.beginFormAttempt?.(event.target)?.("success");
    });
  </script>`;

/** Uses the page like a visitor, and its scripts like the site. */
async function useEverything(tab: Page) {
  // Only files from the disk are chosen like a visitor does it.
  const file = test.info().outputPath(CANARY + ".txt");
  await writeFile(file, CANARY);
  for (const id of ["internal", "file", "contact", "share", "outside"])
    await tab.locator("#" + id).click();
  await tab.locator("#hidden-link").click();
  await tab.locator("#section").press("Enter");
  await tab.locator("#buy").click();
  await tab.locator("#faq").click();
  await tab.locator("#install").selectText();
  await tab.keyboard.press("ControlOrMeta+c");
  await tab.getByLabel("Topic").pressSequentially(CANARY);
  await tab.getByLabel("Password").pressSequentially(CANARY);
  await tab.getByLabel("Attachment").setInputFiles(file);
  await tab.getByRole("button", { name: "Send", exact: true }).click();
  await tab.evaluate(async (canary) => {
    const sdk = Reflect.get(window, "insightflare") as InsightFlareClient;
    const layer = Reflect.get(window, "dataLayer") as unknown[];
    layer.push({ event: "sign_up", plan: "pro", email: canary });
    layer.push({
      event: "purchase",
      ecommerce: {
        transaction_id: canary,
        value: 20,
        currency: "EUR",
        items: [{ item_id: "sku-1", price: 10, quantity: 2 }],
      },
    });
    dispatchEvent(
      new CustomEvent("if:analytics:bookmark", {
        detail: { topic: "News", email: canary },
      }),
    );
    sdk.reportNotFound?.("/moved?token=" + canary);
    sdk.reportPrintDialog?.("invoice");
    const prompt = {};
    sdk.reportPwaPrompt?.(prompt, "shown");
    sdk.reportPwaPrompt?.(prompt, "accepted");
    sdk.beginWebMcpCall?.("lookup")?.("failure", "timeout");
    for (const frame of Array.from(document.querySelectorAll("iframe")))
      frame.contentWindow!.postMessage("play", "*");
    const audio = document.querySelector("audio")!;
    audio.currentTime = 0;
    await audio.play();
    await new Promise((ended) => audio.addEventListener("ended", ended));
  }, CANARY);
}

const about = expect.any(Number);
const field = { form: "contact-form", action: "/contact" };
const edited = {
  ...field,
  changed: true,
  focusMs: about,
  hesitationMs: about,
  refocusCount: 0,
};
const played = { playedMs: about, watchedPercent: about, completed: true };
const media = {
  html5: { provider: "html5", type: "audio", name: "audio", title: "Silence" },
  youtube: {
    provider: "youtube",
    type: "video",
    name: "zoo",
    videoId: "jNQXAC9IVRw",
    title: "Me at the zoo",
    durationMs: 1000,
  },
  vimeo: {
    provider: "vimeo",
    type: "video",
    videoId: "824804225",
    durationMs: 1000,
  },
};
const starts = [
  { ...media.html5, durationMs: about },
  media.youtube,
  media.vimeo,
];
/** What one use of the page leaves behind. */
const EXPECTED: Record<string, Record<string, unknown>[]> = {
  "#site_search": [{ query: "guide", method: "url" }],
  "#element_impression": [{ name: "hero", visibleRatio: about }],
  "#internal_click": [
    { path: "/guide", target: "same_tab", text: "Read the guide" },
  ],
  "#file_download": [
    {
      path: "/files/report.pdf",
      host: "HOST",
      extension: "pdf",
      name: "file",
    },
  ],
  "#contact_click": [{ channel: "email", name: "contact" }],
  "#share": [{ channel: "x", action: "intent" }],
  // Links for sharing lead away too.
  "#outbound_click": [
    { url: "https://x.com/intent/post", domain: "x.com", text: "Share" },
    {
      url: "https://docs.example.test/start",
      domain: "docs.example.test",
      text: "Docs",
    },
  ],
  "#anchor_navigation": [{ anchor: "install", text: "Install" }],
  "#element_click": [{ type: "button", name: "buy", text: "Buy now" }],
  "#ui_interaction": [
    { type: "accordion", action: "expand", text: "Shipping" },
  ],
  "#copy": [
    {
      name: "install",
      type: "code",
      text: "pnpm add insightflare",
      length: 21,
    },
  ],
  "#form_start": [{ ...field, hesitationMs: about }],
  "#form_field": [
    { ...edited, field: "topic", type: "text" },
    { ...edited, field: "attachment", type: "file" },
  ],
  "#file_select": [
    {
      ...field,
      field: "attachment",
      category: "document",
      count: 1,
      size: "under_100kb",
    },
  ],
  "#form_submit": [
    {
      ...field,
      outcome: "attempt",
      durationMs: about,
    },
    {
      ...field,
      outcome: "success",
      durationMs: about,
    },
  ],
  "#404": [{ detection: "app", requestedPath: "/moved" }],
  "#print": [{ name: "invoice" }],
  "#pwa_install_prompt": [
    { source: "app", outcome: "shown" },
    { source: "app", outcome: "accepted" },
  ],
  "#webmcp_call": [
    {
      toolKey: "lookup",
      outcome: "failure",
      invocation: "app_adapter",
      durationMs: about,
      errorCode: "timeout",
    },
  ],
  "#media_start": starts,
  "#media_end": starts.map((start) => ({ ...start, ...played })),
  "#network_change": [{ offlineMs: about, effectiveType: "4g" }],
  "#engagement": [
    {
      activeMs: about,
      visibleMs: about,
      idleMs: about,
      endReason: "route",
      method: "activity_timeout",
    },
  ],
  sign_up: [{ plan: "pro" }],
  purchase: [
    {
      itemCount: 2,
      value: 20,
      currency: "EUR",
      items: [{ id: "sku-1", price: 10, quantity: 2 }],
    },
  ],
  bookmark: [{ topic: "News", placement: "article" }],
};

/** Report, title, card, its event, and the row when the card is a list. */
const OFFICIAL_CASES: readonly (readonly [
  string,
  string,
  string,
  string,
  string?,
])[] = [
  ["links", "Links", "outboundClicks", "#outbound_click"],
  ["site-search", "Site search", "searches", "#site_search"],
  ["elements", "Elements", "elementClicks", "#element_click"],
  ["forms", "Forms and files", "formSummary", "#form_start", "Form starts"],
  ["media", "Media playback", "playbackCompletions", "#media_end"],
  ["content-interactions", "Content interactions", "copies", "#copy"],
  ["page-diagnostics", "Page diagnostics", "notFoundObservations", "#404"],
  ["webmcp", "WebMCP calls", "webmcpCalls", "#webmcp_call"],
  ["commerce", "Shop activity", "purchaseObservations", "purchase"],
];

async function expectOfficialCount(
  page: Page,
  eventsUrl: string,
  [id, title, cardId, event, row]: (typeof OFFICIAL_CASES)[number],
) {
  await page.goto(eventsUrl + "/official/" + id, {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByRole("heading", { name: title, exact: true, level: 1 }),
  ).toBeVisible();
  await expectCardText(
    page,
    `${id}-${cardId}`,
    String(EXPECTED[event]!.length),
    row,
  );
  await expect(page.locator("body")).not.toContainText(CANARY);
}

async function expectEditableOfficialCopy(page: Page) {
  const authoredName = "Links fixture copy";
  const fixedCards = page.locator("[data-card-id]");
  const fixedIds = await fixedCards.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-card-id")),
  );
  const writes: Request[] = [];
  const isCreate = (request: Request) =>
    request.method() === "POST" &&
    new URL(request.url()).pathname === "/api/private/custom-analyses";
  const record = (request: Request) => {
    if (isCreate(request)) writes.push(request);
  };
  page.on("request", record);
  try {
    await page
      .getByRole("link", { name: "Create an editable copy", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(authoredName);
    await page.getByRole("button", { name: "Open draft", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: authoredName, exact: true, level: 1 }),
    ).toBeVisible();
    const draft = page.locator("[data-card-id]");
    await expect(draft).toHaveCount(fixedIds.length);
    const draftIds = await draft.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-card-id")),
    );
    expect(draftIds.some((id) => fixedIds.includes(id))).toBe(false);
    expect(writes).toHaveLength(0);

    const response = page.waitForResponse((response) =>
      isCreate(response.request()),
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect((await response).status()).toBe(201);
    await expect(page).toHaveURL(
      /\/events\/analysis\/(?!new(?:[/?#]|$))[^/?#]+/,
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: authoredName, exact: true, level: 1 }),
    ).toBeVisible();
    await expect(page.locator("[data-card-id]")).toHaveCount(fixedIds.length);
    const outbound = page.locator("[data-card-id]").filter({
      has: page.getByRole("heading", {
        name: "Outbound clicks",
        exact: true,
        level: 3,
      }),
    });
    await outbound.scrollIntoViewIfNeeded();
    await expect(
      outbound
        .getByText(String(EXPECTED["#outbound_click"]!.length), { exact: true })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    expect(writes).toHaveLength(1);
  } finally {
    page.off("request", record);
  }
}

const byName = (events: WireEvent[]) => {
  const rows: Record<string, unknown[]> = {};
  for (const { name, properties } of events)
    (rows[name] ??= []).push(properties);
  return rows;
};
const byProvider = (rows: unknown[] = []) =>
  [...(rows as { provider: string }[])].sort((a, b) =>
    a.provider.localeCompare(b.provider),
  );

export function registerTrackerPlugins(x: E2eContext) {
  test("plugins record real use of a page in its visit, only with consent, and reach D1", async ({
    page: admin,
    browser,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const { origin, hostname } = new URL(baseURL!);
    await withRealTime(x, admin, async (syncClock) => {
      const owner = "tracker-plugins";
      const {
        siteIds: [on, off],
      } = await createSites(x, admin, owner, ["plugins-on", "plugins-off"]);
      await savePlugins(admin, on, hostname, {
        ...capturePlugins,
        cmp: { provider: "explicit", category: "analytics", timeoutMs: 1000 },
      });
      await savePlugins(admin, off, hostname, {});
      const path = "/plugin-fixture";
      const open = (siteId: string) =>
        openFixture(browser, {
          origin,
          path: path + "?q=Guide&token=" + CANARY,
          html: page(siteId),
          others: players,
        });

      const plain = await open(off);
      try {
        for (const plugin of Object.keys(capturePlugins))
          expect(plain.features).not.toContain(plugin);
        for (const name of Object.keys(EXPECTED))
          if (name.startsWith("#"))
            expect(plain.script).not.toContain(JSON.stringify(name));
        await useEverything(plain.tab);
        await plain.tab.evaluate(() =>
          Reflect.get(window, "insightflare").track("control"),
        );
        await expect
          .poll(() => Object.keys(byName(plain.events)))
          .toEqual(["control"]);
        await expect
          .poll(() => reportedEvents(x, admin, off))
          .toEqual({ control: 1 });
        plain.expectHealthy();
      } finally {
        await plain.context.close();
      }

      const fixture = await open(on);
      const { tab, events } = fixture;
      const consent = (state: "granted" | "denied") =>
        tab.evaluate(
          (state) =>
            (Reflect.get(window, "insightflare") as InsightFlareClient)
              .setAnalyticsConsent!("analytics", state),
          state,
        );
      try {
        for (const plugin of Object.keys(capturePlugins))
          expect(fixture.features).toContain(plugin);
        // Nothing is recorded or kept for later before the visitor agrees.
        await useEverything(tab);
        expect(events).toEqual([]);
        await tab.reload();
        await consent("granted");
        await useEverything(tab);
        await tab.context().setOffline(true);
        await tab.waitForTimeout(200);
        await tab.context().setOffline(false);
        await expect
          .poll(() => Object.keys(byName(events)))
          .toContain("#network_change");
        // The next page shows nothing that is recorded.
        await tab.evaluate(() => {
          document.querySelector("section")!.remove();
          history.pushState({}, "", "/next");
        });
        await expect
          .poll(() => Object.keys(byName(events)).sort())
          .toEqual(Object.keys(EXPECTED).sort());

        const recorded = byName(events);
        for (const name of Object.keys(EXPECTED)) {
          const rows = EXPECTED[name].map((row) =>
            row.host === "HOST" ? { ...row, host: hostname } : row,
          );
          const media = name.startsWith("#media_");
          expect
            .soft(media ? byProvider(recorded[name]) : recorded[name], name)
            .toEqual(media ? byProvider(rows) : rows);
        }
        const visits = new Set(events.map((row) => row.identity.visitId));
        expect([...visits]).toEqual([expect.any(String)]);
        for (const row of events) expect(row.context.pathname).toBe(path);
        expect(
          JSON.stringify(events.map((row) => [row.name, row.properties])),
        ).not.toContain(CANARY);

        // Let the granted requests reach D1 before revoking consent or
        // closing the browser context, either of which can cancel delivery.
        await expect
          .poll(() => reportedEvents(x, admin, on))
          .toEqual(
            Object.fromEntries(
              Object.entries(EXPECTED).map(([name, rows]) => [
                name,
                rows.length,
              ]),
            ),
          );
        const count = events.length;
        await consent("denied");
        await useEverything(tab);
        expect(events).toHaveLength(count);
        fixture.expectHealthy();
      } finally {
        await fixture.context.close();
      }

      // Requests after a full reload resolve the relative window at the
      // Worker clock. Include the browser-stamped events collected above.
      await syncClock();
      const eventsUrl = `${origin}/en/app/${owner}/plugins-on/events`;
      for (const name of ["#file_download", "#media_end", "#form_field"])
        await verifySystemEventDetail(
          admin,
          eventsUrl,
          name,
          EXPECTED[name].length,
        );

      await test.step("Official reports render SDK observations with exact project counts", async () => {
        for (const report of OFFICIAL_CASES)
          await expectOfficialCount(admin, eventsUrl, report);

        const offUrl = `${origin}/en/app/${owner}/plugins-off/events`;
        await admin.goto(offUrl + "/official/links", {
          waitUntil: "domcontentloaded",
        });
        await expect(
          admin.getByRole("heading", { name: "Links", exact: true, level: 1 }),
        ).toBeVisible();
        await expect(
          admin.getByText("Collection is disabled and no history was found.", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(admin.locator("body")).not.toContainText(
          "docs.example.test",
        );

        await savePlugins(admin, on, hostname, {
          outbound: false,
          internalLinks: false,
          fileDownloads: false,
          contactLinks: false,
          shareTracking: false,
          anchorNavigation: false,
        });
        await expectOfficialCount(admin, eventsUrl, OFFICIAL_CASES[0]!);
        await expect(
          admin.getByText(
            "Some collection is disabled. Previously recorded data is still available.",
            { exact: true },
          ),
        ).toBeVisible();
        await expectEditableOfficialCopy(admin);
      });
    });
  });

  test("transformUrl decides what is recorded of the addresses links lead to", async ({
    page: admin,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const { origin, hostname } = new URL(baseURL!);
    await withRealTime(x, admin, async () => {
      const {
        siteIds: [on, off],
      } = await createSites(x, admin, "url-targets", [
        "url-targets-on",
        "url-targets-off",
      ]);
      const plugins = {
        outbound: DEFAULT_OUTBOUND,
        internalLinks: DEFAULT_INTERNAL_LINKS,
        fileDownloads: DEFAULT_FILE_DOWNLOADS,
      };
      await savePlugins(admin, on, hostname, plugins, {
        pageUrlHookEnabled: true,
      });
      await savePlugins(admin, off, hostname, plugins);
      const path = "/url-target-fixture";
      const links = {
        internal: "/orders/4711",
        download: "/files/4711.pdf",
        outside: "https://docs.example.test/4711",
        elsewhere: "/elsewhere",
        broken: "/broken",
      };
      const html = (siteId: string) => `<!doctype html><script>
          seen = [];
          insightflareOptions = { transformUrl(url, { type }) {
            if (type === "page") return url;
            seen.push([type, url.href]);
            if (url.pathname === "/elsewhere") return "https://evil.example.test/";
            if (url.pathname === "/broken") throw new Error("broken");
            url.pathname = url.pathname.replace("4711", "hidden");
            return url;
          } };
        </script>
        <script src="/script.js?siteId=${encodeURIComponent(siteId)}"></script>
        ${Object.entries(links)
          .map(([id, to]) => `<a id="${id}" href="${to}?t=${CANARY}">${id}</a>`)
          .join(" ")}
        <script>for (const link of document.querySelectorAll("a"))
          link.addEventListener("click", (event) => event.preventDefault());
        </script>`;
      const browse = async (siteId: string) => {
        const fixture = await openFixture(browser, {
          origin,
          path,
          html: html(siteId),
        });
        try {
          for (const id of Object.keys(links))
            await fixture.tab.locator("#" + id).click();
          const seen = await fixture.tab.evaluate(() =>
            Reflect.get(window, "seen"),
          );
          if (siteId === on)
            await expect.poll(() => fixture.events.length).toBe(3);
          fixture.expectHealthy();
          return { seen, events: fixture.events };
        } finally {
          await fixture.context.close();
        }
      };

      const { seen, events } = await browse(on);
      // The hook only sees what could be recorded.
      expect(seen).toEqual([
        ["internal", origin + "/orders/4711"],
        ["download", origin + "/files/4711.pdf"],
        ["outbound", "https://docs.example.test/4711"],
        ["internal", origin + "/elsewhere"],
        ["internal", origin + "/broken"],
      ]);
      expect(byName(events)).toEqual({
        "#internal_click": [
          { path: "/orders/hidden", target: "same_tab", text: "internal" },
        ],
        "#file_download": [
          {
            path: "/files/hidden.pdf",
            host: hostname,
            extension: "pdf",
            name: "download",
          },
        ],
        "#outbound_click": [
          {
            url: "https://docs.example.test/hidden",
            domain: "docs.example.test",
            text: "outside",
          },
        ],
      });
      // Without the setting the hook has no effect, so nothing is recorded.
      expect(await browse(off)).toEqual({ seen: [], events: [] });

      for (const row of events)
        await expect
          .poll(async () => {
            await x.flushSite(admin, on);
            const detail = await apiRequest<EventRecordDetailData["data"]>(
              admin,
              "GET",
              "/api/private/event-record-detail?" +
                new URLSearchParams({
                  siteId: on,
                  eventId: row.recordId,
                  from: String(Date.now() - 600_000),
                  to: String(Date.now() + 600_000),
                  timeZone: "UTC",
                }),
            );
            return [
              detail.payload.data?.eventData,
              detail.payload.data?.context.pathname,
            ];
          })
          .toEqual([row.properties, path]);
    });
  });
}

import { mediaDefinitions } from "@insightflare/sdk-core/media";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { load, type LoadOptions } from "./harness";

let now = 0;
beforeEach(() => {
  now = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
const open: ReturnType<typeof load>[] = [];
afterEach(() => {
  for (const page of open.splice(0)) page.win.close();
  vi.useRealTimers();
});

function visit(
  feature: "htmlMedia" | "youtube" | "vimeo",
  html: string,
  options: LoadOptions = {},
) {
  const page = load(["pageview", "spa", "lifecycle", feature], {
    monotonicNow: () => now,
    ...options,
  });
  page.doc.body.innerHTML = html;
  open.push(page);
  return page;
}
type Page = ReturnType<typeof visit>;

const media = async (page: Page) => {
  const rows = (await page.records()).filter((row) =>
    row.name?.startsWith("#media_"),
  );
  for (const { name, properties } of rows)
    expect(
      mediaDefinitions
        .find((definition) => definition.name === name)!
        .validate(properties),
      JSON.stringify(properties),
    ).toBe(true);
  return rows;
};
const summary = async (page: Page) =>
  (await media(page)).map(({ name, properties: p }) => [
    name.slice(7),
    ...(name === "#media_end"
      ? [p.playedMs, p.watchedPercent, p.completed]
      : name === "#media_error"
        ? [p.error]
        : []),
  ]);

describe("video and audio elements", () => {
  const VIDEO = '<video src="/intro.mp4?token=secret" title="Tour"></video>';

  function player(page: Page, selector = "video,audio") {
    const element = page.doc.querySelector(selector) as any;
    const state: Record<string, unknown> = {
      paused: true,
      ended: false,
      seeking: false,
      currentTime: 0,
      duration: 100,
      playbackRate: 1,
      muted: element.hasAttribute("muted"),
      volume: 1,
      error: null,
      currentSrc: element.getAttribute("src")
        ? new URL(element.getAttribute("src"), "https://example.com").href
        : "",
    };
    for (const key of Object.keys(state))
      Object.defineProperty(element, key, { get: () => state[key] });
    const fire = (type: string, change = {}, target = element) => {
      Object.assign(state, change);
      const event = new page.win.Event(type);
      Object.defineProperty(event, "isTrusted", { value: true });
      target.dispatchEvent(event);
    };
    return {
      element,
      fire,
      play: () => fire("playing", { paused: false, ended: false }),
      /** Plays on, with an update every second. */
      run(seconds: number) {
        for (let i = 0; i < seconds; i++) {
          now += 1000 / (state.playbackRate as number);
          fire("timeupdate", {
            currentTime: (state.currentTime as number) + 1,
          });
        }
      },
      jump(to: number) {
        fire("seeking", { seeking: true, currentTime: to });
        fire("timeupdate");
        fire("timeupdate", { seeking: false });
      },
    };
  }

  it("reports one start and one end with what was really played", async () => {
    const page = visit("htmlMedia", VIDEO);
    const video = player(page);
    video.play();
    video.run(10);
    video.fire("pause", { paused: true });
    now += 60000;
    video.play();
    video.run(10);
    video.jump(5);
    video.run(5);
    page.pagehide();
    const [start, end] = await media(page);
    const facts = {
      provider: "html5",
      type: "video",
      src: "/intro.mp4",
      title: "Tour",
      durationMs: 100000,
    };
    expect(start).toMatchObject({ name: "#media_start", properties: facts });
    // Some of it was played twice.
    expect(end.properties).toEqual({
      ...facts,
      playedMs: 25000,
      watchedPercent: 20,
      completed: false,
    });
    expect(end.identity).toEqual(start.identity);
    expect(start.identity.kind).toBe("visit");
    expect(JSON.stringify([start, end])).not.toContain("secret");
  });

  it("does not count what was jumped over, and counts time, not speed", async () => {
    const page = visit("htmlMedia", VIDEO);
    const video = player(page);
    video.play();
    video.run(2);
    video.jump(90);
    video.fire("timeupdate", { playbackRate: 2 });
    video.run(10);
    video.fire("ended", { ended: true, paused: true });
    // Starting over is another play.
    video.play();
    page.pagehide();
    expect(await summary(page)).toEqual([
      ["start"],
      ["end", 7000, 12, true],
      ["start"],
      ["end", 0, 0, false],
    ]);
  });

  it("ignores moving decoration until the sound is on", async () => {
    const page = visit(
      "htmlMedia",
      '<video muted autoplay loop src="/bg.mp4"></video>',
    );
    const video = player(page);
    video.play();
    video.run(5);
    expect(await media(page)).toEqual([]);
    video.fire("volumechange", { muted: false });
    // One that repeats never ends, but this one got there.
    video.run(94);
    page.pagehide();
    expect(await summary(page)).toEqual([["start"], ["end", 94000, 94, true]]);
  });

  it("starts over on the next page, and knows live streams", async () => {
    const page = visit("htmlMedia", '<audio src="/a.mp3"></audio>');
    const audio = player(page);
    audio.fire("volumechange", { duration: Infinity });
    audio.play();
    audio.run(3);
    page.win.history.pushState({}, "", "/next");
    vi.advanceTimersByTime(300);
    audio.run(2);
    audio.fire("emptied", { duration: NaN, currentTime: 0, paused: true });
    const rows = await media(page);
    expect(rows.map((r) => [r.name, r.context.pathname])).toEqual([
      ["#media_start", "/start"],
      ["#media_end", "/start"],
      ["#media_start", "/next"],
      ["#media_end", "/next"],
    ]);
    expect(rows[1].properties).toEqual({
      provider: "html5",
      type: "audio",
      src: "/a.mp3",
      playedMs: 3000,
      completed: false,
    });
  });

  it("reports each failure once, and only that of the last file", async () => {
    const page = visit(
      "htmlMedia",
      "<video><source id='a'><source id='b'></video>",
    );
    const video = player(page);
    video.fire("error", {}, page.doc.querySelector("#a"));
    expect(await media(page)).toEqual([]);
    video.fire("error", {}, page.doc.querySelector("#b"));
    video.fire("emptied");
    video.fire("error", { error: { code: 2, message: "private" } });
    video.fire("error");
    expect(await summary(page)).toEqual([
      ["error", "unsupported"],
      ["error", "network"],
    ]);
    expect(JSON.stringify(await media(page))).not.toContain("private");
  });

  it("uses the name the site gave it and respects its marks", async () => {
    const play = async (html: string, types = ["video", "audio"]) => {
      const page = visit("htmlMedia", html, {
        config: { htmlMedia: { types } as never },
      });
      player(page).play();
      return (await media(page)).map((row) => row.properties);
    };
    expect(
      await play(
        '<video id="v1" data-insightflare-name="intro" aria-label="Hi"></video>',
      ),
    ).toEqual([expect.objectContaining({ name: "intro", title: "Hi" })]);
    const [masked] = await play(
      '<p data-insightflare-mask><video title="Private"></video></p>',
    );
    expect(masked).not.toHaveProperty("title");
    expect(
      await play("<p data-insightflare-ignore><video></video></p>"),
    ).toEqual([]);
    expect(await play("<video></video>", ["audio"])).toEqual([]);
  });

  it("forgets a play when collection stops, and ignores faked events", async () => {
    const page = visit("htmlMedia", VIDEO);
    const video = player(page);
    video.element.dispatchEvent(new page.win.Event("playing"));
    expect(await media(page)).toEqual([]);
    video.play();
    page.api().setMode("disabled");
    page.api().setMode("active");
    page.pagehide();
    expect(await summary(page)).toEqual([["start"]]);
  });
});

/** An embedded player that sends messages as the real ones do. */
function embed(page: Page, index = 0) {
  const frame = page.doc.querySelectorAll("iframe")[index] as any;
  const postMessage = vi.fn();
  const source = { postMessage };
  Object.defineProperty(frame, "contentWindow", { get: () => source });
  return {
    frame,
    asked: () =>
      postMessage.mock.calls.map(([data, origin]) => [
        JSON.parse(data),
        origin,
      ]),
    say(data: unknown, origin = new URL(frame.src).origin) {
      const event = new page.win.Event("message");
      Object.assign(event, {
        origin,
        source,
        data: typeof data == "string" ? data : JSON.stringify(data),
      });
      page.win.dispatchEvent(event);
    },
    focus() {
      Object.defineProperty(page.doc, "activeElement", {
        configurable: true,
        get: () => frame,
      });
    },
    click() {
      this.focus();
      page.win.dispatchEvent(new page.win.Event("blur"));
      vi.advanceTimersByTime(0);
    },
  };
}

describe("YouTube players", () => {
  const SRC = "https://www.youtube.com/embed/jNQXAC9IVRw?enablejsapi=1";
  const FRAME = `<iframe data-insightflare-name="zoo" src="${SRC}"></iframe>`;
  const info = (info: object) => ({ event: "infoDelivery", info });

  it("follows what a player says", async () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);
    player.say({
      event: "initialDelivery",
      info: {
        duration: 19,
        playerState: -1,
        currentTime: 0,
        videoData: { video_id: "jNQXAC9IVRw", title: "Me at the zoo" },
      },
    });
    player.say(info({ playerState: 1, currentTime: 0 }));
    for (let i = 1; i <= 18; i++) {
      now += 1000;
      player.say(info({ currentTime: i }));
    }
    now += 900;
    player.say(info({ playerState: 0, currentTime: 18.9 }));
    const [start, end] = await media(page);
    const facts = {
      provider: "youtube",
      type: "video",
      name: "zoo",
      videoId: "jNQXAC9IVRw",
      title: "Me at the zoo",
      durationMs: 19000,
    };
    expect(start.properties).toEqual(facts);
    expect(end.properties).toEqual({
      ...facts,
      playedMs: 18900,
      watchedPercent: 99,
      completed: true,
    });
    expect(player.asked()).toEqual([]);
  });

  it("starts anew with the next video of a list", async () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);
    player.say(info({ playerState: 1, currentTime: 0 }));
    player.say(
      info({ videoData: { video_id: "dQw4w9WgXcQ" }, currentTime: 0 }),
    );
    const rows = await media(page);
    expect(rows.map((r) => [r.name, r.properties.videoId])).toEqual([
      ["#media_start", "jNQXAC9IVRw"],
      ["#media_end", "jNQXAC9IVRw"],
      ["#media_start", "dQw4w9WgXcQ"],
    ]);
  });

  it("reports why a video cannot be played", async () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);
    player.say({ event: "onError", info: 101 });
    player.say({ event: "onError", info: 150 });
    expect(await summary(page)).toEqual([["error", "blocked"]]);
  });

  it("only listens to players on the page", async () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);
    const play = info({ playerState: 1, currentTime: 0 });
    player.say(play, "https://evil.test");
    player.say("not json");
    player.say(null);
    player.frame.setAttribute("data-insightflare-ignore", "");
    player.say(play);
    expect(await media(page)).toEqual([]);
  });

  it("asks a silent player only if the page has no script for it", () => {
    const asked = (html: string, before?: (page: Page) => void) => {
      const page = visit("youtube", html);
      const player = embed(page);
      before?.(page);
      player.click();
      expect(player.asked()).toEqual([]);
      vi.advanceTimersByTime(1000);
      return player.asked();
    };
    expect(asked(FRAME)).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);
    expect(asked(FRAME.replace("?enablejsapi=1", ""))).toEqual([]);
    expect(asked(FRAME, (page) => ((page.win as any).YT = {}))).toEqual([]);
    expect(
      asked(
        `${FRAME}<script src="https://www.youtube.com/iframe_api"></script>`,
      ),
    ).toEqual([]);
  });

  it("stops focus polling and cancels the handshake when collection is disabled", () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);
    player.click();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);
    expect(player.asked()).toEqual([]);
  });

  it("recovers a cancelled YouTube handshake after re-enable and refocus without replaying revoked data or duplicating completed handshakes", async () => {
    const page = visit("youtube", FRAME);
    const player = embed(page);

    // 1. First focus schedules the 1000ms handshake timer; revoke before timeout.
    player.click();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(player.asked()).toEqual([]);
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);

    // 2. While disabled, time passing and player messages must neither post nor record.
    vi.advanceTimersByTime(5000);
    player.say(info({ playerState: 1, currentTime: 0 }));
    expect(vi.getTimerCount()).toBe(0);
    expect(player.asked()).toEqual([]);
    expect(await media(page)).toEqual([]);

    // 3. Re-enable and refocus the same unanswered iframe: handshake recovers cleanly.
    page.api().setMode("active");
    player.click();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(player.asked()).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(player.asked()).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);

    // 4. Subsequent revoke/re-enable/refocus after the handshake was already sent
    //    must not issue a duplicate handshake.
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    page.api().setMode("active");
    player.click();
    vi.advanceTimersByTime(1000);
    expect(player.asked()).toHaveLength(1);

    // 5. Playback after recovery records only post-recovery data (no revoked replay).
    player.say(info({ playerState: 1, currentTime: 5 }));
    now += 2000;
    player.say(info({ playerState: 0, currentTime: 7 }));
    expect(await summary(page)).toEqual([
      ["start"],
      ["end", 2000, undefined, true],
    ]);
  });

  it.each([
    ["data-insightflare-private", false],
    ["data-insightflare-private", true],
    ["data-insightflare-ignore", false],
    ["data-insightflare-ignore", true],
  ] as const)(
    "skips delayed handshake while %s is set (ancestor=%s), recovers once public again, and does not duplicate sent handshakes",
    async (attr, onAncestor) => {
      const page = visit("youtube", `<div>${FRAME}</div>`);
      const player = embed(page);
      const target = onAncestor ? player.frame.parentElement! : player.frame;

      // 1. Public first focus schedules the 1000ms handshake timer.
      player.click();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(player.asked()).toEqual([]);

      // 2. Marking the iframe or an ancestor private before timeout suppresses
      //    the delayed handshake and ignores private-period playback messages.
      target.setAttribute(attr, "");
      vi.advanceTimersByTime(1000);
      expect(player.asked()).toEqual([]);
      player.click();
      vi.advanceTimersByTime(1000);
      expect(player.asked()).toEqual([]);
      player.say(info({ playerState: 1, currentTime: 0 }));
      expect(await media(page)).toEqual([]);

      // Move focus off the iframe so look() stops before testing refocus recovery.
      Object.defineProperty(page.doc, "activeElement", {
        configurable: true,
        get: () => page.doc.body,
      });
      vi.advanceTimersByTime(1000);
      expect(vi.getTimerCount()).toBe(0);

      // 3. Removing the private marker and refocusing recovers the undispatched
      //    handshake after the normal 1000ms delay.
      target.removeAttribute(attr);
      player.click();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(player.asked()).toEqual([]);
      vi.advanceTimersByTime(1000);
      expect(player.asked()).toEqual([
        [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
      ]);

      // 4. Re-toggling privacy and refocusing after the handshake was sent must
      //    not issue a duplicate handshake.
      target.setAttribute(attr, "");
      Object.defineProperty(page.doc, "activeElement", {
        configurable: true,
        get: () => page.doc.body,
      });
      vi.advanceTimersByTime(1000);
      target.removeAttribute(attr);
      player.click();
      vi.advanceTimersByTime(1000);
      expect(player.asked()).toHaveLength(1);

      // 5. Playback after recovery tracks cleanly without replaying private data,
      //    and refocusing after established playback never duplicates handshakes.
      player.say(info({ playerState: 1, currentTime: 10 }));
      now += 3000;
      player.say(info({ playerState: 0, currentTime: 13 }));
      expect(await summary(page)).toEqual([
        ["start"],
        ["end", 3000, undefined, true],
      ]);
      player.click();
      vi.advanceTimersByTime(1000);
      expect(player.asked()).toHaveLength(1);
    },
  );

  it("fails silently if iframe.src is cleared during the handshake delay", () => {
    for (const clear of [
      (frame: HTMLIFrameElement) => {
        frame.src = "";
      },
      (frame: HTMLIFrameElement) => {
        frame.removeAttribute("src");
      },
    ]) {
      const page = visit("youtube", FRAME);
      const player = embed(page);
      player.click();
      clear(player.frame);
      expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
      expect(player.asked()).toEqual([]);
    }
  });
});

describe("Vimeo players", () => {
  const SRC = "https://player.vimeo.com/video/824804225?h=privatehash";
  const FRAME = `<iframe src="${SRC}"></iframe>`;

  it("asks for events and follows them", async () => {
    const page = visit("vimeo", FRAME);
    const player = embed(page);
    player.say({ event: "ready" });
    expect(player.asked()).toContainEqual([
      { method: "addEventListener", value: "timeupdate" },
      "https://player.vimeo.com",
    ]);
    player.say({ method: "getVideoTitle", value: "Launch" });
    const at = (event: string, seconds: number) =>
      player.say({ event, data: { seconds, duration: 10 } });
    at("playing", 0);
    for (let i = 1; i <= 4; i++) {
      now += 1000;
      at("timeupdate", i);
    }
    at("pause", 4);
    at("seeking", 8);
    at("timeupdate", 8);
    page.pagehide();
    const [start, end] = await media(page);
    expect(start.properties).toEqual({
      provider: "vimeo",
      type: "video",
      videoId: "824804225",
      title: "Launch",
      durationMs: 10000,
    });
    expect(end.properties).toMatchObject({
      playedMs: 4000,
      watchedPercent: 40,
      completed: false,
    });
    expect(JSON.stringify([start, end])).not.toContain("privatehash");
  });

  it("reports failures of the player, not of the page's own calls", async () => {
    const page = visit("vimeo", FRAME);
    const player = embed(page);
    player.say({
      event: "error",
      data: { method: "setVolume", name: "TypeError" },
    });
    player.say({ event: "error", data: { name: "PrivacyError" } });
    expect(await summary(page)).toEqual([["error", "blocked"]]);
  });

  it("asks a player that was already loaded once somebody clicks on it", () => {
    const page = visit("vimeo", FRAME + FRAME);
    const [first, second] = [embed(page, 0), embed(page, 1)];
    first.click();
    expect(first.asked().length).toBeGreaterThan(5);
    // Going on to the next one does not reach the page as an event.
    second.focus();
    vi.advanceTimersByTime(1000);
    expect(second.asked().length).toBeGreaterThan(5);
  });

  it("ignores background videos", async () => {
    const page = visit(
      "vimeo",
      FRAME.replace("?h=privatehash", "?background=1"),
    );
    embed(page).say({ event: "playing", data: { seconds: 0, duration: 9 } });
    expect(await media(page)).toEqual([]);
  });

  it("stops focus polling and sends no messages after collection is disabled", () => {
    const page = visit("vimeo", FRAME + FRAME);
    const [first, second] = [embed(page, 0), embed(page, 1)];
    first.focus();
    page.win.dispatchEvent(new page.win.Event("blur"));
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);
    expect(first.asked()).toEqual([]);
    expect(second.asked()).toEqual([]);

    page.api().setMode("active");
    first.click();
    const firstAskCount = first.asked().length;
    expect(firstAskCount).toBeGreaterThan(5);
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    second.focus();
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);
    expect(second.asked()).toEqual([]);

    page.api().setMode("active");
    first.click();
    expect(first.asked()).toHaveLength(firstAskCount);
  });
});

describe("embedded player caching, polling, and shared listeners", () => {
  const YT_SRC = "https://www.youtube.com/embed/jNQXAC9IVRw?enablejsapi=1";
  const YT_SRC_2 = "https://www.youtube.com/embed/dQw4w9WgXcQ?enablejsapi=1";
  const VIMEO_SRC = "https://player.vimeo.com/video/824804225";
  const ytInfo = (info: object) => ({ event: "infoDelivery", info });

  function visitBoth(html: string, options: LoadOptions = {}) {
    const page = load(["pageview", "spa", "lifecycle", "youtube", "vimeo"], {
      monotonicNow: () => now,
      ...options,
    });
    page.doc.body.innerHTML = html;
    open.push(page);
    return page;
  }

  it("registers one shared message and one shared blur listener and honors per-provider disable", async () => {
    const page = visitBoth(
      `<iframe src="${YT_SRC}"></iframe><iframe src="${VIMEO_SRC}"></iframe>`,
    );
    expect(page.listeners.window.filter((t) => t === "message")).toHaveLength(
      1,
    );
    expect(page.listeners.window.filter((t) => t === "blur")).toHaveLength(1);

    const yt = embed(page, 0);
    const vimeo = embed(page, 1);

    // Disable YouTube at runtime; Vimeo still tracks.
    (page.win as any).insightflareOptions = { disable: ["youtube"] };
    yt.say(ytInfo({ playerState: 1, currentTime: 0 }));
    vimeo.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    expect((await media(page)).map((r) => r.properties.provider)).toEqual([
      "vimeo",
    ]);

    // Switch disable to Vimeo; YouTube now tracks while Vimeo stops.
    (page.win as any).insightflareOptions = { disable: ["vimeo"] };
    yt.say(ytInfo({ playerState: 1, currentTime: 0 }));
    now += 2000;
    vimeo.say({ event: "ended", data: { seconds: 2, duration: 10 } });
    expect(
      (await media(page)).map((r) => [r.name, r.properties.provider]),
    ).toEqual([
      ["#media_start", "vimeo"],
      ["#media_start", "youtube"],
    ]);
  });

  it("dispatches steady-state messages from the WeakMap cache without querySelectorAll", async () => {
    const nonMedia = Array.from(
      { length: 19 },
      (_, i) => `<iframe src="https://ads.example.com/frame-${i}"></iframe>`,
    ).join("");
    const page = visitBoth(`${nonMedia}<iframe src="${YT_SRC}"></iframe>`);
    const player = embed(page, 19);

    // Warm the cache with the initial play message.
    player.say(ytInfo({ playerState: 1, currentTime: 0, duration: 30 }));

    const querySpy = vi.spyOn(page.doc, "querySelectorAll");

    for (let i = 1; i <= 20; i++) {
      now += 1000;
      player.say(ytInfo({ currentTime: i }));
    }
    player.say(ytInfo({ playerState: 0, currentTime: 20 }));

    expect(querySpy).not.toHaveBeenCalled();

    const [start, end] = await media(page);
    expect(start.name).toBe("#media_start");
    expect(end.properties).toMatchObject({
      provider: "youtube",
      videoId: "jNQXAC9IVRw",
      playedMs: 20000,
    });
  });

  it("invalidates cached sources when an iframe is detached or its src changes", async () => {
    // 1. Mutated src to a different video finishes old play and starts new play.
    const page = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const player = embed(page, 0);
    player.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    now += 3000;
    player.say(ytInfo({ currentTime: 3 }));

    player.frame.src = YT_SRC_2;
    player.say(ytInfo({ playerState: 1, currentTime: 0, duration: 25 }));
    now += 2000;
    player.say(ytInfo({ currentTime: 2 }));

    // 2. Mutated src to a non-media URL finishes active play and ignores further messages.
    player.frame.src = "https://other.example/page";
    player.say(
      ytInfo({ playerState: 1, currentTime: 5 }),
      "https://www.youtube.com",
    );

    const rows = await media(page);
    expect(
      rows.map((r) => [r.name, r.properties.videoId, r.properties.playedMs]),
    ).toEqual([
      ["#media_start", "jNQXAC9IVRw", undefined],
      ["#media_end", "jNQXAC9IVRw", 3000],
      ["#media_start", "dQw4w9WgXcQ", undefined],
      ["#media_end", "dQw4w9WgXcQ", 2000],
    ]);

    // 3. Detached iframe invalidates cache and ignores subsequent messages.
    const page2 = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const player2 = embed(page2, 0);
    player2.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    player2.frame.remove();
    now += 5000;
    player2.say(
      ytInfo({ playerState: 0, currentTime: 5 }),
      "https://www.youtube.com",
    );
    expect(await summary(page2)).toEqual([["start"]]);
  });

  it("does not warm the cache on malformed messages and respects ignore and private attributes", async () => {
    const page = visitBoth(
      `<div id="wrap"><iframe src="${YT_SRC}"></iframe></div>`,
    );
    const player = embed(page, 0);
    const play = ytInfo({ playerState: 1, currentTime: 0 });
    player.say("not json");
    player.say(null);
    player.say(42);
    page.doc
      .querySelector("#wrap")!
      .setAttribute("data-insightflare-private", "");
    player.say(play);
    expect(await media(page)).toEqual([]);

    const page2 = visitBoth(
      `<div data-insightflare-ignore><iframe src="${VIMEO_SRC}"></iframe></div>` +
        `<div data-insightflare-private><iframe src="${VIMEO_SRC}"></iframe></div>`,
    );
    const [ignored, priv] = [embed(page2, 0), embed(page2, 1)];
    ignored.click();
    priv.click();
    expect(ignored.asked()).toEqual([]);
    expect(priv.asked()).toEqual([]);
    ignored.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    priv.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    expect(await media(page2)).toEqual([]);
  });

  it("supports multi-iframe Vimeo focus handoff and stops polling once focus leaves frames", () => {
    const page = visitBoth(
      `<iframe src="${VIMEO_SRC}"></iframe><iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const [first, second] = [embed(page, 0), embed(page, 1)];
    first.click();
    expect(first.asked().length).toBeGreaterThan(5);
    second.focus();
    vi.advanceTimersByTime(1000);
    expect(second.asked().length).toBeGreaterThan(5);
    second.say({ event: "ready" });
    Object.defineProperty(page.doc, "activeElement", {
      configurable: true,
      get: () => page.doc.body,
    });
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds fast polling then drops to low-cost slow watch without redundant DOM walks, stopping on page focus or disable", () => {
    const page = visitBoth(
      `<iframe src="https://ads.example.com/ad"></iframe>` +
        `<iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const nonMedia = embed(page, 0);
    const vimeo = embed(page, 1);

    // Non-media iframe: bounded fast ticks then 5s slow watch (17 timers in 60s vs 60+ before)
    // and zero redundant closest() privacy walks after the initial focus check.
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    nonMedia.click();
    const closestSpy = vi.spyOn(nonMedia.frame, "closest");
    vi.advanceTimersByTime(60000);
    expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(17);
    expect(closestSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    setTimeoutSpy.mockClear();
    closestSpy.mockRestore();

    // Returning focus to the page stops the slow watch completely.
    Object.defineProperty(page.doc, "activeElement", {
      configurable: true,
      get: () => page.doc.body,
    });
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);

    // Already-heard media iframe: bounded timers and zero redundant closest() walks.
    vimeo.say({ event: "ready" });
    vimeo.click();
    const vimeoClosestSpy = vi.spyOn(vimeo.frame, "closest");
    vi.advanceTimersByTime(60000);
    expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(17);
    expect(vimeoClosestSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    setTimeoutSpy.mockRestore();
    vimeoClosestSpy.mockRestore();

    Object.defineProperty(page.doc, "activeElement", {
      configurable: true,
      get: () => page.doc.body,
    });
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);

    // Disabling collection mid-poll immediately cancels the pending timer.
    const page3 = visitBoth(`<iframe src="${VIMEO_SRC}"></iframe>`);
    const unheard3 = embed(page3, 0);
    unheard3.click();
    expect(vi.getTimerCount()).toBe(1);
    page3.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("initializes an uninitialized Vimeo iframe after delayed focus switches without window blur from non-media, already-heard, and post-5-attempt frames", () => {
    // 1. Delayed switch from a non-media iframe (well past the 5-attempt fast phase).
    const page1 = visitBoth(
      `<iframe src="https://ads.example.com/ad"></iframe>` +
        `<iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const [nonMedia, vimeo1] = [embed(page1, 0), embed(page1, 1)];
    nonMedia.click();
    vi.advanceTimersByTime(15000);
    expect(vimeo1.asked()).toEqual([]);
    // Move focus directly to Vimeo without another window blur.
    vimeo1.focus();
    vi.advanceTimersByTime(5000);
    expect(vimeo1.asked().length).toBeGreaterThan(5);

    // 2. Delayed switch from an already-heard media iframe (well past the fast phase).
    const page2 = visitBoth(
      `<iframe src="${YT_SRC}"></iframe><iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const [heardYt, vimeo2] = [embed(page2, 0), embed(page2, 1)];
    heardYt.say(ytInfo({ playerState: 1, currentTime: 0, duration: 30 }));
    heardYt.click();
    vi.advanceTimersByTime(15000);
    expect(vimeo2.asked()).toEqual([]);
    vimeo2.focus();
    vi.advanceTimersByTime(5000);
    expect(vimeo2.asked().length).toBeGreaterThan(5);

    // 3. Delayed switch from an unheard media iframe after >5 polling attempts.
    const page3 = visitBoth(
      `<iframe src="${VIMEO_SRC}"></iframe><iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const [unheardFirst, vimeo3] = [embed(page3, 0), embed(page3, 1)];
    unheardFirst.click();
    expect(unheardFirst.asked().length).toBeGreaterThan(5);
    vi.advanceTimersByTime(15000);
    expect(vimeo3.asked()).toEqual([]);
    vimeo3.focus();
    vi.advanceTimersByTime(5000);
    expect(vimeo3.asked().length).toBeGreaterThan(5);
  });

  it("initializes Vimeo when the same focused iframe changes src from non-media or another provider without another blur", async () => {
    // 1. Same focused DOM element transitions from non-media to Vimeo after dropping into slow watch.
    const page1 = visitBoth(
      `<iframe src="https://ads.example.com/ad"></iframe>`,
    );
    const frame1 = embed(page1, 0);
    frame1.click();
    vi.advanceTimersByTime(15000);
    expect(frame1.asked()).toEqual([]);

    // Mutate src on the SAME focused iframe without another window blur.
    frame1.frame.src = VIMEO_SRC;
    vi.advanceTimersByTime(5000);
    const firstAskCount = frame1.asked().length;
    expect(firstAskCount).toBeGreaterThan(5);
    expect(frame1.asked()).toContainEqual([
      { method: "addEventListener", value: "playing" },
      "https://player.vimeo.com",
    ]);

    // Subsequent ticks with unchanged src must not duplicate subscriptions or walk closest().
    const closestSpy = vi.spyOn(frame1.frame, "closest");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    vi.advanceTimersByTime(60000);
    expect(frame1.asked()).toHaveLength(firstAskCount);
    expect(closestSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(17);
    closestSpy.mockRestore();
    setTimeoutSpy.mockRestore();

    // 2. Same focused DOM element transitions from active YouTube playback to Vimeo without blur.
    const page2 = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const frame2 = embed(page2, 0);
    frame2.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    now += 3000;
    frame2.say(ytInfo({ currentTime: 3 }));
    frame2.click();
    vi.advanceTimersByTime(15000);
    expect(frame2.asked()).toEqual([]);

    frame2.frame.src = VIMEO_SRC;
    vi.advanceTimersByTime(5000);
    const vimeoAskCount = frame2.asked().length;
    expect(vimeoAskCount).toBeGreaterThan(5);
    vi.advanceTimersByTime(15000);
    expect(frame2.asked()).toHaveLength(vimeoAskCount);
    expect(
      (await media(page2)).map((r) => [
        r.name,
        r.properties.provider,
        r.properties.playedMs,
      ]),
    ).toEqual([
      ["#media_start", "youtube", undefined],
      ["#media_end", "youtube", 3000],
    ]);

    // 3. Same-iframe transition respects privacy flags and runtime disable.
    const page3 = visitBoth(
      `<div id="wrap"><iframe src="https://ads.example.com/ad"></iframe></div>`,
    );
    const frame3 = embed(page3, 0);
    frame3.click();
    vi.advanceTimersByTime(6000);
    page3.doc
      .querySelector("#wrap")!
      .setAttribute("data-insightflare-private", "");
    frame3.frame.src = VIMEO_SRC;
    vi.advanceTimersByTime(10000);
    expect(frame3.asked()).toEqual([]);

    const page4 = visitBoth(
      `<iframe src="https://ads.example.com/ad"></iframe>`,
    );
    const frame4 = embed(page4, 0);
    frame4.click();
    vi.advanceTimersByTime(6000);
    (page4.win as any).insightflareOptions = { disable: ["vimeo"] };
    frame4.frame.src = VIMEO_SRC;
    vi.advanceTimersByTime(10000);
    expect(frame4.asked()).toEqual([]);
  });

  it("re-evaluates dynamic privacy attributes on cached sources for iframe and ancestor without leaking media identifiers", async () => {
    for (const attr of [
      "data-insightflare-private",
      "data-insightflare-ignore",
    ]) {
      for (const target of ["iframe", "ancestor"] as const) {
        const page = visitBoth(
          `<div id="wrap"><iframe data-insightflare-name="secret-yt" src="${YT_SRC}"></iframe></div>` +
            `<div id="vwrap"><iframe data-insightflare-name="secret-vimeo" src="${VIMEO_SRC}"></iframe></div>`,
        );
        const yt = embed(page, 0);
        const vimeo = embed(page, 1);

        // Warm the WeakMap cache on ordinary iframes before setting privacy flags.
        yt.say({
          event: "initialDelivery",
          info: {
            duration: 19,
            playerState: -1,
            currentTime: 0,
            videoData: { video_id: "jNQXAC9IVRw", title: "Secret YT" },
          },
        });
        vimeo.say({ method: "getVideoTitle", value: "Secret Vimeo" });

        const ytTarget =
          target === "iframe" ? yt.frame : page.doc.querySelector("#wrap")!;
        const vimeoTarget =
          target === "iframe" ? vimeo.frame : page.doc.querySelector("#vwrap")!;
        ytTarget.setAttribute(attr, "");
        vimeoTarget.setAttribute(attr, "");

        const querySpy = vi.spyOn(page.doc, "querySelectorAll");
        yt.say(ytInfo({ playerState: 1, currentTime: 0 }));
        now += 2000;
        yt.say(ytInfo({ playerState: 0, currentTime: 2 }));
        yt.say({ event: "onError", info: 101 });
        vimeo.say({ event: "ready" });
        vimeo.say({ event: "playing", data: { seconds: 0, duration: 10 } });
        vimeo.say({ event: "ended", data: { seconds: 2, duration: 10 } });
        vimeo.say({ event: "error", data: { name: "PrivacyError" } });

        // Cache hit still avoids full-DOM iframe scans.
        expect(querySpy).not.toHaveBeenCalled();
        expect(vimeo.asked()).toEqual([]);

        const rows = await media(page);
        expect(rows).toEqual([]);
        const serialized = JSON.stringify(await page.records());
        expect(serialized).not.toContain("jNQXAC9IVRw");
        expect(serialized).not.toContain("824804225");
        expect(serialized).not.toContain("Secret YT");
        expect(serialized).not.toContain("Secret Vimeo");
      }
    }

    // Mutating src on a cached frame after marking it private must not emit #media_end.
    const pageSrc = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const playerSrc = embed(pageSrc, 0);
    playerSrc.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    now += 2000;
    playerSrc.frame.setAttribute("data-insightflare-private", "");
    playerSrc.frame.src = YT_SRC_2;
    playerSrc.say(ytInfo({ playerState: 1, currentTime: 0, duration: 25 }));
    expect(await summary(pageSrc)).toEqual([["start"]]);
  });

  it("tracks formerly private frames once privacy attributes are removed and preserves allowed unaffected frames", async () => {
    const page = visitBoth(
      `<div id="priv" data-insightflare-private><iframe src="${YT_SRC}"></iframe></div>` +
        `<div id="dyn"><iframe src="${YT_SRC_2}"></iframe></div>` +
        `<iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const formerlyPrivate = embed(page, 0);
    const dynamicPrivate = embed(page, 1);
    const allowedFrame = embed(page, 2);

    // 1. Initially private frame ignores messages.
    formerlyPrivate.say(
      ytInfo({ playerState: 1, currentTime: 0, duration: 20 }),
    );
    expect(await media(page)).toEqual([]);

    // 2. Warm cache on dynamicPrivate and allowedFrame.
    dynamicPrivate.say({
      event: "initialDelivery",
      info: { duration: 25, playerState: -1, currentTime: 0 },
    });
    allowedFrame.say({ method: "getVideoTitle", value: "Allowed Video" });

    // 3. Remove privacy attribute from formerlyPrivate; set it on dynamicPrivate's ancestor.
    page.doc
      .querySelector("#priv")!
      .removeAttribute("data-insightflare-private");
    page.doc
      .querySelector("#dyn")!
      .setAttribute("data-insightflare-ignore", "");

    // Formerly private frame now tracks and warms its cache.
    formerlyPrivate.say(
      ytInfo({ playerState: 1, currentTime: 0, duration: 20 }),
    );

    const querySpy = vi.spyOn(page.doc, "querySelectorAll");
    now += 3000;
    formerlyPrivate.say(ytInfo({ playerState: 0, currentTime: 3 }));
    dynamicPrivate.say(
      ytInfo({ playerState: 1, currentTime: 0, duration: 25 }),
    );
    allowedFrame.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    now += 2000;
    allowedFrame.say({ event: "ended", data: { seconds: 2, duration: 10 } });

    // Steady-state dispatch for formerlyPrivate, dynamicPrivate, and allowedFrame all hit cache.
    expect(querySpy).not.toHaveBeenCalled();

    expect(
      (await media(page)).map((r) => [
        r.name,
        r.properties.provider,
        r.properties.videoId,
      ]),
    ).toEqual([
      ["#media_start", "youtube", "jNQXAC9IVRw"],
      ["#media_end", "youtube", "jNQXAC9IVRw"],
      ["#media_start", "vimeo", "824804225"],
      ["#media_end", "vimeo", "824804225"],
    ]);

    // 4. Removing dynamic privacy flag from dynamicPrivate allows subsequent cached messages.
    page.doc.querySelector("#dyn")!.removeAttribute("data-insightflare-ignore");
    dynamicPrivate.say(
      ytInfo({ playerState: 1, currentTime: 0, duration: 25 }),
    );
    expect(querySpy).not.toHaveBeenCalled();
    expect(
      (await media(page)).map((r) => [r.name, r.properties.videoId]),
    ).toContainEqual(["#media_start", "dQw4w9WgXcQ"]);
  });

  it("coordinates consent teardown with cached privacy checks and guards post() on cleared or private frames", async () => {
    const page = visitBoth(
      `<div id="wrap"><iframe src="${YT_SRC}"></iframe></div>` +
        `<iframe src="${VIMEO_SRC}"></iframe>`,
    );
    const yt = embed(page, 0);
    const vimeo = embed(page, 1);

    // Warm cache on both frames and start focus polling on a second page.
    yt.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    vimeo.say({ event: "playing", data: { seconds: 0, duration: 10 } });

    // Revoke consent: active plays are forgotten, messages while disabled are ignored.
    page.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);
    yt.say(ytInfo({ playerState: 0, currentTime: 5 }));
    vimeo.say({ event: "ended", data: { seconds: 5, duration: 10 } });

    // Mark YouTube frame private while consent is disabled, then re-enable consent.
    page.doc
      .querySelector("#wrap")!
      .setAttribute("data-insightflare-private", "");
    page.api().setMode("active");

    const querySpy = vi.spyOn(page.doc, "querySelectorAll");
    yt.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
    vimeo.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    expect(querySpy).not.toHaveBeenCalled();

    expect(
      (await media(page)).map((r) => [r.name, r.properties.provider]),
    ).toEqual([
      ["#media_start", "youtube"],
      ["#media_start", "vimeo"],
      ["#media_start", "vimeo"],
    ]);

    // Deferred YouTube handshake post() must not throw on cleared src or post to a private frame.
    const page2 = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const yt2 = embed(page2, 0);
    yt2.click();
    yt2.frame.src = "";
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(yt2.asked()).toEqual([]);

    const page3 = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const yt3 = embed(page3, 0);
    yt3.click();
    yt3.frame.setAttribute("data-insightflare-private", "");
    vi.advanceTimersByTime(1000);
    expect(yt3.asked()).toEqual([]);
  });

  it("retries an undispatched YouTube handshake after temporary iframe/ancestor privacy or disabled mode without duplicating sent handshakes", async () => {
    for (const attr of [
      "data-insightflare-private",
      "data-insightflare-ignore",
    ]) {
      for (const target of ["iframe", "ancestor"] as const) {
        const page = visitBoth(
          `<div id="wrap"><iframe src="${YT_SRC}"></iframe></div>`,
        );
        const yt = embed(page, 0);
        const markerNode =
          target === "iframe" ? yt.frame : page.doc.querySelector("#wrap")!;

        // 1. First focus on public iframe schedules the 1000ms YouTube handshake.
        yt.click();
        expect(yt.asked()).toEqual([]);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        // 2. Temporary privacy/ignore marker blocks post() when the timer fires.
        markerNode.setAttribute(attr, "");
        vi.advanceTimersByTime(1000);
        expect(yt.asked()).toEqual([]);

        // Still zero posts while private, even after refocus + polling.
        yt.click();
        vi.advanceTimersByTime(60000);
        expect(yt.asked()).toEqual([]);

        // 3. Removing the marker and refocusing retries the undispatched handshake.
        markerNode.removeAttribute(attr);
        yt.click();
        expect(yt.asked()).toEqual([]);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        vi.advanceTimersByTime(1000);
        expect(yt.asked()).toEqual([
          [
            { event: "listening", channel: "widget" },
            "https://www.youtube.com",
          ],
        ]);

        // 4. Already-dispatched handshake must not duplicate on bounded polling,
        //    refocus, or subsequent temporary privacy toggles.
        vi.advanceTimersByTime(60000);
        yt.click();
        vi.advanceTimersByTime(1000);
        markerNode.setAttribute(attr, "");
        markerNode.removeAttribute(attr);
        yt.click();
        vi.advanceTimersByTime(60000);
        expect(yt.asked()).toHaveLength(1);

        // 5. Established handshake tracks playback and does not duplicate on refocus.
        yt.say(ytInfo({ playerState: 1, currentTime: 0, duration: 20 }));
        yt.click();
        vi.advanceTimersByTime(1000);
        expect(yt.asked()).toHaveLength(1);
        Object.defineProperty(page.doc, "activeElement", {
          configurable: true,
          get: () => page.doc.body,
        });
        vi.advanceTimersByTime(1000);
        expect(vi.getTimerCount()).toBe(0);
        expect(await summary(page)).toEqual([["start"]]);
      }
    }

    // Consent disabled before the 1000ms timeout also blocks post() and retries once re-enabled.
    const page = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    const yt = embed(page, 0);
    yt.click();
    page.api().setMode("disabled");
    vi.advanceTimersByTime(1000);
    expect(yt.asked()).toEqual([]);

    page.api().setMode("active");
    yt.click();
    vi.advanceTimersByTime(1000);
    expect(yt.asked()).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);

    // Refocusing after dispatch does not duplicate.
    yt.click();
    vi.advanceTimersByTime(60000);
    expect(yt.asked()).toHaveLength(1);
  });

  it("initializes a focused Vimeo iframe once after a private/ignore marker is removed without blur, refocus, or synthetic messages", async () => {
    for (const attr of [
      "data-insightflare-private",
      "data-insightflare-ignore",
    ]) {
      const page = visitBoth(
        `<div id="wrap" ${attr}><iframe src="${VIMEO_SRC}"></iframe></div>`,
      );
      const vimeo = embed(page, 0);
      const wrap = page.doc.querySelector("#wrap")!;

      // 1. Focus the Vimeo iframe under a private ancestor with no proactive postMessage.
      vimeo.click();
      expect(vimeo.asked()).toEqual([]);

      // 2. Over 15s while private: zero posts, zero media events, and bounded slow-interval checks.
      const privateClosestSpy = vi.spyOn(vimeo.frame, "closest");
      vi.advanceTimersByTime(15000);
      expect(vimeo.asked()).toEqual([]);
      expect(await media(page)).toEqual([]);
      expect(privateClosestSpy.mock.calls.length).toBeLessThanOrEqual(4);
      privateClosestSpy.mockRestore();

      // 3. Remove the private marker while keeping the same focused iframe/src,
      //    with no window blur, no refocus, and no synthetic postMessage.
      wrap.removeAttribute(attr);
      vi.advanceTimersByTime(5000);
      const askCount = vimeo.asked().length;
      expect(askCount).toBe(10);
      expect(vimeo.asked()).toContainEqual([
        { method: "addEventListener", value: "playing" },
        "https://player.vimeo.com",
      ]);
      expect(vimeo.asked()).toContainEqual([
        { method: "getVideoTitle" },
        "https://player.vimeo.com",
      ]);

      // 4. Waiting through 75s total must not duplicate initialization or re-run closest()
      //    now that the embed is initialized.
      const postInitClosestSpy = vi.spyOn(vimeo.frame, "closest");
      vi.advanceTimersByTime(55000);
      expect(vimeo.asked()).toHaveLength(askCount);
      expect(postInitClosestSpy).not.toHaveBeenCalled();
      postInitClosestSpy.mockRestore();

      // Leaving the iframe stops polling cleanly.
      Object.defineProperty(page.doc, "activeElement", {
        configurable: true,
        get: () => page.doc.body,
      });
      vi.advanceTimersByTime(5000);
      expect(vi.getTimerCount()).toBe(0);
    }

    // Consent disabled or runtime disable: ["vimeo"] must still block after marker removal.
    const disabledPage = visitBoth(
      `<div id="wrap" data-insightflare-private><iframe src="${VIMEO_SRC}"></iframe></div>`,
    );
    const disabledVimeo = embed(disabledPage, 0);
    disabledVimeo.click();
    vi.advanceTimersByTime(15000);
    disabledPage.api().setMode("disabled");
    disabledPage.doc
      .querySelector("#wrap")!
      .removeAttribute("data-insightflare-private");
    vi.advanceTimersByTime(60000);
    expect(disabledVimeo.asked()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    const offPage = visitBoth(
      `<div id="wrap" data-insightflare-private><iframe src="${VIMEO_SRC}"></iframe></div>`,
    );
    (offPage.win as any).insightflareOptions = { disable: ["vimeo"] };
    const offVimeo = embed(offPage, 0);
    offVimeo.click();
    vi.advanceTimersByTime(15000);
    offPage.doc
      .querySelector("#wrap")!
      .removeAttribute("data-insightflare-private");
    const offClosestSpy = vi.spyOn(offVimeo.frame, "closest");
    vi.advanceTimersByTime(60000);
    expect(offVimeo.asked()).toEqual([]);
    expect(offClosestSpy).not.toHaveBeenCalled();
    offClosestSpy.mockRestore();

    // Non-media iframe under a private ancestor stays on the fast path with zero closest() walks.
    const nonMediaPage = visitBoth(
      `<div id="wrap" data-insightflare-private><iframe src="https://ads.example.com/ad"></iframe></div>`,
    );
    const nonMedia = embed(nonMediaPage, 0);
    nonMedia.click();
    const nonMediaClosestSpy = vi.spyOn(nonMedia.frame, "closest");
    vi.advanceTimersByTime(15000);
    nonMediaPage.doc
      .querySelector("#wrap")!
      .removeAttribute("data-insightflare-private");
    vi.advanceTimersByTime(60000);
    expect(nonMedia.asked()).toEqual([]);
    expect(nonMediaClosestSpy).not.toHaveBeenCalled();
    nonMediaClosestSpy.mockRestore();
  });

  it("does not delete a newer Embed or send an unnecessary YouTube listening handshake when a same-WindowProxy cross-provider transition receives a proactive message before the delayed timer", async () => {
    // 1. Proactive YouTube initialDelivery before the 1s handshake timer:
    //    stale Vimeo source-cache invalidation must not delete the newer YouTube Embed.
    const page = visitBoth(`<iframe src="${VIMEO_SRC}"></iframe>`);
    const player = embed(page, 0);

    // Warm the sources WeakMap with Embed A (Vimeo) and start focus polling.
    player.say({ event: "playing", data: { seconds: 0, duration: 10 } });
    now += 2000;
    player.say({ event: "timeupdate", data: { seconds: 2, duration: 10 } });
    player.click();
    expect(player.asked()).toEqual([]);

    // While focused (no second blur), transition the same iframe WindowProxy to YouTube enablejsapi=1.
    player.frame.src = YT_SRC;
    // Fast poll tick detects src change, finishes Vimeo Embed A, creates YouTube Embed B,
    // and schedules the 1000ms YouTube listening handshake timer.
    vi.advanceTimersByTime(1000);
    expect(player.asked()).toEqual([]);

    // YouTube proactively sends initialDelivery from the same WindowProxy before the 1s timer fires.
    vi.advanceTimersByTime(500);
    player.say({
      event: "initialDelivery",
      info: {
        duration: 19,
        playerState: -1,
        currentTime: 0,
        videoData: { video_id: "jNQXAC9IVRw", title: "Proactive YT" },
      },
    });

    // When Embed B's pending 1000ms timer fires, Embed B.heard_ is true so zero listening handshakes are sent.
    vi.advanceTimersByTime(5000);
    expect(player.asked()).toEqual([]);

    // Steady-state YouTube messages hit the updated source cache and record playback cleanly.
    const querySpy = vi.spyOn(page.doc, "querySelectorAll");
    player.say(ytInfo({ playerState: 1, currentTime: 0, duration: 19 }));
    now += 3000;
    player.say(ytInfo({ playerState: 0, currentTime: 3 }));
    expect(querySpy).not.toHaveBeenCalled();
    querySpy.mockRestore();

    expect(
      (await media(page)).map((r) => [
        r.name,
        r.properties.provider,
        r.properties.videoId,
        r.properties.playedMs,
      ]),
    ).toEqual([
      ["#media_start", "vimeo", "824804225", undefined],
      ["#media_end", "vimeo", "824804225", 2000],
      ["#media_start", "youtube", "jNQXAC9IVRw", undefined],
      ["#media_end", "youtube", "jNQXAC9IVRw", 3000],
    ]);

    // 2. No-message positive control: same WindowProxy Vimeo -> YouTube transition with no proactive
    //    message must still send exactly one listening handshake when the 1s timer fires.
    const controlPage = visitBoth(`<iframe src="${VIMEO_SRC}"></iframe>`);
    const control = embed(controlPage, 0);
    control.say({ method: "getVideoTitle", value: "Vimeo First" });
    control.click();
    expect(control.asked()).toEqual([]);

    control.frame.src = YT_SRC;
    vi.advanceTimersByTime(1000);
    expect(control.asked()).toEqual([]);

    vi.advanceTimersByTime(1000);
    expect(control.asked()).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);

    // No duplicate listening handshakes on subsequent bounded polling ticks.
    vi.advanceTimersByTime(15000);
    expect(control.asked()).toHaveLength(1);
  });

  it("does not schedule focus polling when all installed embed providers are disabled, while preserving handoff and re-eligibility when one provider remains enabled", async () => {
    // 1. Single installed provider (Vimeo only), explicitly disabled, global mode active:
    //    blur must schedule zero timers (0 wakeups in 60s and indefinitely).
    const singlePage = visit("vimeo", `<iframe src="${VIMEO_SRC}"></iframe>`);
    (singlePage.win as any).insightflareOptions = { disable: ["vimeo"] };
    const singleVimeo = embed(singlePage, 0);
    const singleSetTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const singleClosestSpy = vi.spyOn(singleVimeo.frame, "closest");
    singleVimeo.click();
    expect(singleSetTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(singleSetTimeoutSpy).not.toHaveBeenCalled();
    expect(singleClosestSpy).not.toHaveBeenCalled();
    expect(singleVimeo.asked()).toEqual([]);
    expect(await media(singlePage)).toEqual([]);

    // Re-enabling Vimeo and refocusing resumes normal initialization.
    (singlePage.win as any).insightflareOptions = {};
    singleVimeo.click();
    expect(singleVimeo.asked()).toHaveLength(10);
    singleSetTimeoutSpy.mockRestore();
    singleClosestSpy.mockRestore();
    singlePage.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);

    // 2. Both providers installed (YouTube + Vimeo), both disabled:
    //    blur must schedule zero timers, and disabling both mid-focus must stop polling.
    const bothDisabledPage = visitBoth(
      `<iframe src="${VIMEO_SRC}"></iframe><iframe src="${YT_SRC}"></iframe>`,
    );
    (bothDisabledPage.win as any).insightflareOptions = {
      disable: ["youtube", "vimeo"],
    };
    const bothVimeo = embed(bothDisabledPage, 0);
    const bothYt = embed(bothDisabledPage, 1);
    const bothSetTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    bothVimeo.click();
    bothYt.click();
    expect(bothSetTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(bothSetTimeoutSpy).not.toHaveBeenCalled();
    expect(bothVimeo.asked()).toEqual([]);
    expect(bothYt.asked()).toEqual([]);

    // Start polling while enabled, then disable both providers mid-focus:
    // polling stops on the next tick with zero further wakeups over 60s.
    (bothDisabledPage.win as any).insightflareOptions = {};
    bothVimeo.click();
    expect(bothVimeo.asked()).toHaveLength(10);
    expect(vi.getTimerCount()).toBe(1);
    (bothDisabledPage.win as any).insightflareOptions = {
      disable: ["youtube", "vimeo"],
    };
    bothSetTimeoutSpy.mockClear();
    vi.advanceTimersByTime(60000);
    expect(bothSetTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    bothSetTimeoutSpy.mockRestore();

    // 3a. Both providers installed, only YouTube enabled (disable: ["vimeo"]):
    //     Vimeo is blocked, while same-iframe cross-provider src change (Vimeo -> YouTube)
    //     and focus handoff to a formerly private YouTube iframe still initialize YouTube once.
    const ytOnlyPage = visitBoth(
      `<iframe src="${VIMEO_SRC}"></iframe>` +
        `<div id="yt-wrap" data-insightflare-private><iframe src="${YT_SRC}"></iframe></div>`,
    );
    (ytOnlyPage.win as any).insightflareOptions = { disable: ["vimeo"] };
    const disabledVimeo = embed(ytOnlyPage, 0);
    const privateYt = embed(ytOnlyPage, 1);

    const vimeoClosestSpy = vi.spyOn(disabledVimeo.frame, "closest");
    disabledVimeo.click();
    vi.advanceTimersByTime(10000);
    expect(disabledVimeo.asked()).toEqual([]);
    expect(vimeoClosestSpy).not.toHaveBeenCalled();
    vimeoClosestSpy.mockRestore();

    // Same-iframe cross-provider src transition (Vimeo -> YouTube) without another blur.
    // After 10s (fast ticks at 1..4s, slow tick at 9s), the next slow tick fires at 14s (+4s)
    // and schedules the 1s YouTube listening handshake for 15s (+1s).
    disabledVimeo.frame.src = YT_SRC;
    vi.advanceTimersByTime(4000);
    expect(disabledVimeo.asked()).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(disabledVimeo.asked()).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);

    // Focus handoff without another blur to a second YouTube iframe under a private ancestor,
    // then privacy-marker removal without blur initializes it once.
    privateYt.focus();
    vi.advanceTimersByTime(15000);
    expect(privateYt.asked()).toEqual([]);
    ytOnlyPage.doc
      .querySelector("#yt-wrap")!
      .removeAttribute("data-insightflare-private");
    vi.advanceTimersByTime(6000);
    expect(privateYt.asked()).toEqual([
      [{ event: "listening", channel: "widget" }, "https://www.youtube.com"],
    ]);
    vi.advanceTimersByTime(30000);
    expect(privateYt.asked()).toHaveLength(1);
    ytOnlyPage.api().setMode("disabled");
    expect(vi.getTimerCount()).toBe(0);

    // 3b. Both providers installed, only Vimeo enabled (disable: ["youtube"]):
    //     YouTube is blocked, while same-iframe src change (YouTube -> Vimeo) initializes Vimeo once.
    const vimeoOnlyPage = visitBoth(`<iframe src="${YT_SRC}"></iframe>`);
    (vimeoOnlyPage.win as any).insightflareOptions = { disable: ["youtube"] };
    const switched = embed(vimeoOnlyPage, 0);
    switched.click();
    vi.advanceTimersByTime(10000);
    expect(switched.asked()).toEqual([]);

    switched.frame.src = VIMEO_SRC;
    vi.advanceTimersByTime(5000);
    expect(switched.asked()).toHaveLength(10);
    vi.advanceTimersByTime(30000);
    expect(switched.asked()).toHaveLength(10);
  });
});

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

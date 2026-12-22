import { describe, expect, it } from "vitest";

import { load } from "./harness";

const config = {
  mediaKeys: ["intro_video"],
  mediaTypes: ["video" as const],
  milestones: [25, 50, 75, 100] as (25 | 50 | 75 | 100)[],
  reportPause: true,
};

function fixture(modes?: Record<string, unknown>) {
  let now = 0;
  const t = load(["htmlMedia"], {
    config: { htmlMedia: config },
    sampleClock: () => now,
    options: modes,
  });
  const media = t.doc.createElement("video");
  t.doc.body.append(media);
  const playback = {
    paused: false,
    ended: false,
    seeking: false,
    currentTime: 0,
    duration: 4,
    readyState: 4,
    playbackRate: 1,
    error: null as { code: number; message: string } | null,
  };
  for (const key of Object.keys(playback) as (keyof typeof playback)[])
    Object.defineProperty(media, key, { get: () => playback[key] });
  function signal(type: string, time?: number, position?: number) {
    if (time !== undefined) now = time;
    if (position !== undefined) playback.currentTime = position;
    media.dispatchEvent(new t.win.Event(type));
  }
  return { t, media, playback, signal };
}

describe("explicit HTML media capture", () => {
  it("does not observe a configured player until it leaves a private region", async () => {
    const { t, media, signal } = fixture();
    const p = t.doc.createElement("section");
    p.setAttribute("data-insightflare-private", "");
    t.doc.body.append(p);
    p.append(media);
    media.setAttribute("data-insightflare-media-key", "intro_video");
    try {
      signal("playing", 100, 0);
      signal("timeupdate", 2100, 2);
      expect(await t.records()).toEqual([]);
      p.removeAttribute("data-insightflare-private");
      signal("playing", 2200, 2);
      expect((await t.records()).map((r) => r.name)).toEqual(["#media_start"]);
    } finally {
      await t.win.happyDOM.close();
    }
  });
  it("observes natural start, quartiles and terminal separately, never replays context or payload", async () => {
    const { t, media, playback, signal } = fixture({
      beforeSend(record: { properties: Record<string, unknown> }) {
        record.properties.title = "DO NOT SEND";
        return record;
      },
    });
    try {
      media.src = "https://user.test/private?token=secret";
      media.setAttribute("data-insightflare-media-key", "intro_video");
      signal("playing", 100, 0);
      for (let i = 1; i <= 4; i++) signal("timeupdate", 100 + 1000 * i, i);
      playback.ended = playback.paused = true;
      signal("pause", 4101, 4);
      signal("ended", 4102, 4);
      signal("ended", 4103, 4);
      playback.ended = playback.paused = false;
      signal("playing", 4104, 0);
      const rows = await t.records();
      expect(rows.map((r) => r.name)).toEqual([
        "#media_start",
        ...Array(4).fill("#media_progress"),
        "#media_end",
        "#media_start",
      ]);
      expect(
        rows
          .filter((r) => r.name === "#media_progress")
          .map((r) => r.properties.milestone),
      ).toEqual([25, 50, 75, 100]);
      expect(rows.at(0)).toMatchObject({
        context: {
          hostname: "example.com",
          pathname: "/__insightflare_path_withheld__",
        },
        identity: { kind: "standalone" },
        properties: {
          mediaKey: "intro_video",
          provider: "html5",
          mediaType: "video",
        },
      });
      expect(JSON.stringify(rows)).not.toMatch(/secret|user.test|DO NOT SEND/);
      expect(
        t.sent.every((s) => s.init?.referrerPolicy === "no-referrer"),
      ).toBe(true);
    } finally {
      t.win.close();
    }
  });
  it("does not backfill after seek, buffer or hidden; records end without claiming full playback", async () => {
    const { t, media, playback, signal } = fixture();
    try {
      signal("playing", 10, 0);
      media.setAttribute("data-insightflare-media-key", "intro_video");
      signal("playing", 20, 0);
      playback.seeking = true;
      signal("seeking", 50, 3.8);
      signal("timeupdate", 100, 3.8);
      playback.seeking = false;
      signal("seeked", 120, 3.8);
      signal("timeupdate", 130, 3.8);
      signal("timeupdate", 140, 3.8);
      playback.ended = playback.paused = true;
      signal("ended", 240, 4);
      expect((await t.records()).map((r) => r.name)).toEqual([
        "#media_start",
        "#media_end",
      ]);
    } finally {
      t.win.close();
    }
  });
  it("keeps one playback across tab switches without inferring offscreen progress", async () => {
    const { t, media, playback, signal } = fixture();
    try {
      media.setAttribute("data-insightflare-media-key", "intro_video");
      signal("playing", 100, 0);
      signal("timeupdate", 1200, 1.1);
      t.hide();
      signal("timeupdate", 2200, 2.1);
      playback.paused = true;
      signal("pause", 2300, 2.2);
      playback.paused = false;
      signal("playing", 2400, 2.2);
      t.show();
      signal("timeupdate", 3000, 2.8);
      signal("timeupdate", 3300, 3.1);
      t.hide();
      playback.paused = playback.ended = true;
      signal("ended", 4200, 4);
      expect(
        (await t.records()).map((r) => [r.name, r.properties.milestone]),
      ).toEqual([
        ["#media_start", undefined],
        ["#media_progress", 25],
        ["#media_pause", undefined],
        ["#media_progress", 75],
        ["#media_end", undefined],
      ]);
    } finally {
      t.win.close();
    }
  });
  it("does not start a playback that begins out of view", async () => {
    const { t, media, signal } = fixture();
    try {
      media.setAttribute("data-insightflare-media-key", "intro_video");
      t.hide();
      signal("playing", 100, 0);
      signal("timeupdate", 1200, 1.1);
      expect(await t.records()).toEqual([]);
    } finally {
      t.win.close();
    }
  });
  it("clears generations on actual detach/reinsert, not on a hidden document", async () => {
    const { t, media, playback, signal } = fixture();
    try {
      media.setAttribute("data-insightflare-media-key", "intro_video");
      signal("playing", 20, 0);
      media.remove();
      t.doc.body.append(media);
      signal("playing", 30, 0.1);
      t.hide();
      signal("timeupdate", 1200, 1.4);
      t.show();
      playback.paused = playback.ended = true;
      signal("ended", 1300, 4);
      expect((await t.records()).map((r) => r.name)).toEqual([
        "#media_start",
        "#media_start",
        "#media_end",
      ]);
    } finally {
      t.win.close();
    }
  });
  it("limits pause, dedupes media errors per source, omits unknown live timing and clears consent state", async () => {
    const { t, media, playback, signal } = fixture();
    try {
      media.setAttribute("data-insightflare-media-key", "intro_video");
      playback.duration = Infinity;
      signal("playing", 10, 0);
      playback.paused = true;
      signal("pause", 20, 10);
      playback.paused = false;
      signal("playing", 30, 10);
      playback.paused = true;
      signal("pause", 40, 10);
      playback.error = { code: 2, message: "hidden error" };
      signal("error", 41);
      signal("error", 42);
      t.api().setMode("pending");
      signal("error", 43);
      t.api().setMode("active");
      signal("pause", 50);
      signal("loadstart", 51);
      signal("error", 52);
      const rows = await t.records();
      expect(rows.map((r) => r.name)).toEqual([
        "#media_start",
        "#media_pause",
        "#media_error",
        "#media_error",
      ]);
      expect(rows[2].properties.errorCode).toBe("network");
      expect(JSON.stringify(rows)).not.toMatch(
        /durationMs|positionMs|hidden error/,
      );
    } finally {
      t.win.close();
    }
  });
});

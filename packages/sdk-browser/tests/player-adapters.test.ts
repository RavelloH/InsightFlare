import { expect, it } from "vitest";
import { load, BASE_CONFIG } from "./harness";
import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import {
  acceptsRemoteMedia,
  isRemoteMediaConfig,
} from "@insightflare/sdk-config/media";
import type { HtmlMediaConfig } from "@insightflare/sdk-config/media";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
} from "@insightflare/sdk-config/settings";
const c: HtmlMediaConfig = {
  mediaKeys: ["public_intro"],
  mediaTypes: ["video"],
  milestones: [25, 50, 75, 100],
  reportPause: true,
};
function fixture() {
  let now = 0;
  const t = load(["youtube", "vimeo"], {
    config: { youtube: c, vimeo: c },
    sampleClock: () => now,
  });
  const frame = t.doc.createElement("iframe");
  t.doc.body.append(frame);
  Object.defineProperty(frame, "src", {
    get() {
      throw Error("must not inspect embed URL");
    },
  });
  const time = (n: number) => {
    now = n;
  };
  return { t, frame, time };
}
it.each(["YouTube", "Vimeo"] as const)(
  "records %s actual playback, one quantile each, no raw embed details",
  async (provider) => {
    const { t, frame, time } = fixture();
    try {
      const h = t
        .api()
        ["observe" + provider + "Player"](frame, "public_intro")!;
      h.observe({ kind: "progress", position: 0, duration: 4 });
      h.observe({ kind: "playing", position: 0, duration: 4 });
      for (let i = 1; i <= 4; i++) {
        time(i * 1000);
        h.observe({ kind: "progress", position: i, duration: 4 });
      }
      time(4100);
      h.observe({ kind: "ended", position: 4, duration: 4 });
      h.observe({ kind: "ended", position: 4, duration: 4 });
      time(4500);
      h.observe({ kind: "playing", position: 0, duration: 4 });
      const rows = await t.records();
      expect(rows.map((r) => r.name)).toEqual([
        "#media_start",
        ...Array(4).fill("#media_progress"),
        "#media_end",
        "#media_start",
      ]);
      expect(rows.slice(1, 5).map((r) => r.properties.milestone)).toEqual([
        25, 50, 75, 100,
      ]);
      expect(
        rows.every((r) => r.properties.provider === provider.toLowerCase()),
      ).toBe(true);
      expect(
        t.sent.every((r) => r.init?.referrerPolicy === "no-referrer"),
      ).toBe(true);
    } finally {
      t.win.close();
    }
  },
);
it("drops seek, duplicate pause, unavailable sample, destroyed and replaced callbacks", async () => {
  const { t, frame, time } = fixture();
  try {
    const a = t.api().observeYouTubePlayer(frame, "public_intro")!;
    a.observe({ kind: "playing", position: 0, duration: 10 });
    time(300);
    a.observe({ kind: "seeking" });
    a.observe({ kind: "progress", position: 9, duration: 10 });
    time(500);
    a.observe({ kind: "playing", position: 9, duration: 10 });
    time(900);
    a.observe({ kind: "pause", position: 9.4, duration: 10 });
    a.observe({ kind: "pause" });
    time(1100);
    a.observe({ kind: "playing" });
    a.observe({ kind: "progress" });
    const b = t.api().observeVimeoPlayer(frame, "public_intro")!;
    a.observe({ kind: "ended" });
    b.observe({ kind: "playing" });
    b.destroy();
    b.observe({ kind: "ended" });
    expect(
      (await t.records()).map((r) => [r.properties.provider, r.name]),
    ).toEqual([
      ["youtube", "#media_start"],
      ["youtube", "#media_pause"],
      ["vimeo", "#media_start"],
    ]);
  } finally {
    t.win.close();
  }
});
it("enforces explicit policy and ignores stale callbacks after privacy revoke/regrant", async () => {
  const { t, frame } = fixture();
  try {
    expect(t.api().observeYouTubePlayer(frame, "unknown")).toBeUndefined();
    const video = t.doc.createElement("video");
    t.doc.body.append(video);
    expect(t.api().observeYouTubePlayer(video, "public_intro")).toBeUndefined();
    const a = t.api().observeYouTubePlayer(frame, "public_intro")!;
    t.api().setMode("disabled");
    t.api().setMode("active");
    a.observe({ kind: "playing" });
    const b = t.api().observeVimeoPlayer(frame, "public_intro")!;
    frame.remove();
    b.observe({ kind: "playing" });
    expect(await t.records()).toEqual([]);
  } finally {
    t.win.close();
  }
});
it("omits disabled adapters/options independently and validates exact server provider scopes", () => {
  const off = assembleTracker(TRACKER_FRAGMENTS, [], {
    ...BASE_CONFIG,
    youtube: c,
    vimeo: c,
  });
  const on = assembleTracker(TRACKER_FRAGMENTS, ["youtube"], {
    ...BASE_CONFIG,
    youtube: c,
    vimeo: c,
  });
  expect(off).not.toMatch(
    /observeVimeoPlayer|observeYouTubePlayer|public_intro/,
  );
  expect(on).toContain("observeYouTubePlayer");
  expect(on).not.toContain("observeVimeoPlayer");
  expect(isRemoteMediaConfig({ ...c, mediaTypes: ["audio"] })).toBe(false);
  expect(
    isTrackerFeatureSettings({
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      youtube: c,
      vimeo: false,
    }),
  ).toBe(true);
  const p = {
    provider: "youtube",
    mediaKey: "public_intro",
    mediaType: "video",
  };
  expect(acceptsRemoteMedia({ youtube: c }, "#media_start", p)).toBe(true);
  expect(acceptsRemoteMedia({ vimeo: c }, "#media_start", p)).toBe(false);
  expect(
    acceptsRemoteMedia({ youtube: c }, "#media_start", {
      ...p,
      mediaType: "audio",
    }),
  ).toBe(false);
  expect(
    acceptsRemoteMedia(
      { youtube: { ...c, reportPause: false } },
      "#media_pause",
      p,
    ),
  ).toBe(false);
});

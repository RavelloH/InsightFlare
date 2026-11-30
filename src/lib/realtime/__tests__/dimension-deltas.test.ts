import { describe, expect, it } from "vitest";

import { createFixedDimensionDeltas } from "@/lib/realtime/dimension-deltas";

describe("fixed dimension deltas", () => {
  it("drops only the overflowing dimension and releases consumed facts", () => {
    const p = createFixedDimensionDeltas(100);
    for (let i = 0; i < 600; i++) {
      const id = String(i);
      p.capture(
        {
          visitId: id,
          pathname: "/p/" + id,
          country: "JP",
          deviceType: "mobile",
        },
        100 + i,
      );
      p.activate(id, 100 + i);
    }
    expect(p.read()?.rows.path).toBeUndefined();
    expect(p.read()?.rows.country).toEqual([["JP", 600]]);
    expect(p.read()?.rows.deviceType).toEqual([["mobile", 600]]);
    expect(p.read()?.rows.domain).toEqual([["__direct__", 600]]);
    const old = p.read();
    p.capture({ visitId: "prior", country: "US" }, 99);
    p.activate("prior", 99);
    expect(p.read()).toBe(old);
    p.dispose();
    expect(p.read()).toBeUndefined();
  });
  it("deduplicates visitor/label pairs, independently of coordinates and report novelty", () => {
    const p = createFixedDimensionDeltas(100);
    const add = (
      id: string,
      visitorId: string,
      pathname: string,
      novel: boolean,
      latitude = 35.12345,
    ) => {
      p.capture(
        {
          visitId: id,
          visitorId,
          pathname,
          country: "JP",
          latitude,
          longitude: 139.2345,
        },
        100,
      );
      p.activate(id, 100, novel);
    };
    add("a", "old", "/a", false);
    add("b", "old", "/a", false);
    add("c", "new", "/a", true);
    add("d", "new", "/b", true);
    expect(p.read()?.visitorRows?.path).toEqual([
      ["/a", 2, 1],
      ["/b", 1, 1],
    ]);
    expect(p.read()?.visitorRows?.country).toEqual([["JP", 2, 1]]);
    expect(p.read()?.points).toEqual([
      {
        latitude: 35.123,
        longitude: 139.235,
        country: "JP",
        pointCount: 4,
        timestampMs: 100,
      },
    ]);
    add("e", "x", "/a", false, 100);
    expect(p.read()?.points?.[0].pointCount).toBe(4);
    p.capture({ visitId: "unknown", visitorId: "other", pathname: "/a" }, 101);
    p.activate("unknown", 101);
    expect(p.read()?.visitorRows?.path?.[0]).toEqual(["/a", 4, null]);
  });
  it("fails closed if the parent activates an uncaptured post-cut visit", () => {
    const p = createFixedDimensionDeltas(100);
    p.capture({ visitId: "a", country: "JP" }, 100);
    p.activate("a", 100);
    expect(p.read()?.rows.country).toEqual([["JP", 1]]);
    p.activate("unknown", 101);
    expect(p.read()).toBeUndefined();
  });
});

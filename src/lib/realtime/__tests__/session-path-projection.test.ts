import { describe, expect, it } from "vitest";

import {
  createSessionPathProjection,
  createSessionPathSeedCollector,
} from "@/lib/realtime/session-path-projection";
describe("session path projection", () => {
  it("collects only complete recent sessions, including empty paths and ties", () => {
    const p = createSessionPathSeedCollector();
    p.add("complete", "z", 90, "/last");
    p.add("complete", "a", 90, "/first");
    p.add("complete", "empty", 80, "");
    p.add("incomplete", "only", 95, "/partial");
    p.add("blank", "b", 96, "");
    expect(
      p.read(
        new Map([
          ["complete", 3],
          ["incomplete", 2],
          ["blank", 1],
        ]),
      ),
    ).toEqual([
      ["complete", [90, "a", "/first"], [90, "z", "/last"]],
      ["blank", null, null],
    ]);
  });
  it("moves existing exit contributions and preserves entry; new sessions use earliest and latest nonempty paths", () => {
    const p = createSessionPathProjection(100);
    p.install([
      ["old", [10, "a", "/home"], [95, "z", "/old"]],
      ["blank", null, null],
    ]);
    p.observe("old", "n", 101, "/new", false);
    p.observe("old", "n", 101, "/new", false);
    p.observe("old", "m", 100, "/middle", false);
    p.observe("old", "z", 101, "/final", false);
    p.observe("unknown", "u", 102, "/unknown", false);
    p.observe("fresh", "c", 110, "/third", true);
    p.observe("fresh", "a", 105, "/first", true);
    p.observe("fresh", "e", 120, "/third", true);
    p.observe("blank", "v", 122, "/blank", false);
    expect(p.read()).toEqual({
      entry: [
        ["/first", 1],
        ["/blank", 1],
      ],
      exit: [
        ["/old", -1],
        ["/final", 1],
        ["/third", 1],
        ["/blank", 1],
      ],
    });
    const previous = p.read();
    p.observe("fresh", "e", 120, "/third", true);
    p.observe("fresh", "f", 125, "", true);
    expect(p.read()).toBe(previous);
  });
  it("drops only its own projection for invalid seed or capacity overflow", () => {
    const p = createSessionPathProjection(100);
    p.install([["bad", [100, "a", "/a"], [100, "a", "/a"]]]);
    p.observe("new", "n", 101, "/a", true);
    expect(p.read()).toBeUndefined();
    const q = createSessionPathProjection(100);
    q.install(undefined);
    for (let i = 0; i < 513; i++)
      q.observe(String(i), "v" + i, 101, "/p/" + i, true);
    expect(q.read()).toBeUndefined();
  });

  it("rejects oversized historical candidates and keeps unknown historical paths out of the projection", () => {
    const collector = createSessionPathSeedCollector();
    collector.add("s", "v", 90, "/".repeat(513));
    expect(collector.read(new Map([["s", 1]]))).toBeUndefined();
    const bounded = createSessionPathSeedCollector();
    for (let i = 0; i < 2049; i++) bounded.add("s" + i, "v", 90, "");
    expect(bounded.read(new Map())).toBeUndefined();
    const duplicate = createSessionPathProjection(100);
    duplicate.install([
      ["s", null, null],
      ["s", null, null],
    ]);
    duplicate.observe("new", "n", 101, "/new", true);
    expect(duplicate.read()).toBeUndefined();
    const p = createSessionPathProjection(100);
    p.install(undefined);
    p.install([["s", null, null]]);
    p.observe("s", "n", 101, "/unknown", false);
    expect(p.read()).toBeUndefined();
    p.observe("new", "n", 101, "/new", true);
    expect(p.read()?.entry).toEqual([["/new", 1]]);
    p.observe("new", "v", 102, "/".repeat(513), true);
    expect(p.read()).toBeUndefined();
  });
  it("bounds tracked bytes even when all sessions use the same path", () => {
    const p = createSessionPathProjection(100);
    p.install(undefined);
    for (let i = 0; i < 512; i++)
      p.observe("s" + i, "v", 101, "/".repeat(500), true);
    expect(p.read()).toBeUndefined();
  });
});

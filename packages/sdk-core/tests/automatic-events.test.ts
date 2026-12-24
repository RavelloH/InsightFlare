import { cleanUrl } from "@insightflare/sdk-core/privacy";
import {
  resolveEventName,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

type Properties = Record<string, unknown>;
const valid = (name: string, properties: Properties) =>
  systemEventRegistry.get(name)!.validate(properties, () => undefined);

const time = {
  activeMs: 1000,
  visibleMs: 3000,
  idleMs: 2000,
  endReason: "leave",
  method: "activity_timeout",
};

/** [event, id, every field, what may be left out, what must not be sent] */
const EVENTS: [string, number, Properties, string[], Properties[]][] = [
  [
    "#internal_click",
    -121,
    { path: "/docs", host: "shop.example.com", target: "new_tab", text: "Go" },
    ["host", "text"],
    [{ path: "docs" }, { target: "window" }, { text: "x".repeat(65) }],
  ],
  [
    "#file_download",
    -103,
    { path: "/a.pdf", host: "example.com", extension: "pdf", name: "guide" },
    ["extension", "name"],
    [{ extension: "PDF" }, { host: "" }, { path: "/" + "a".repeat(500) }],
  ],
  [
    "#contact_click",
    -122,
    { channel: "phone", name: "support" },
    ["name"],
    [{ channel: "fax" }, { address: "a@b.co" }],
  ],
  [
    "#share",
    -123,
    { channel: "native", action: "completed", path: "/post" },
    ["path"],
    [{ action: "liked" }, { channel: "mastodon" }],
  ],
  [
    "#anchor_navigation",
    -128,
    { anchor: "安装", text: "安装" },
    ["text"],
    [{ anchor: "" }, { anchor: 1 }],
  ],
  [
    "#element_click",
    -104,
    { type: "button", name: "buy", text: "Buy", group: "plans" },
    ["name", "text", "group"],
    [{ type: "div" }, { text: "" }, { value: "x" }],
  ],
  [
    "#element_impression",
    -105,
    { name: "hero", group: "top", visibleRatio: 60 },
    ["group"],
    [{ visibleRatio: 0 }, { visibleRatio: 60.5 }, { visibleRatio: NaN }],
  ],
  [
    "#engagement",
    -130,
    time,
    [],
    [{ activeMs: 0 }, { activeMs: 3001 }, { idleMs: 0 }, { key: "a" }],
  ],
  [
    "#404",
    -102,
    { detection: "app", requestedPath: "/old" },
    ["requestedPath"],
    [{ detection: "guess" }, { requestedPath: "https://a.example/" }],
  ],
];

describe.each(EVENTS)("%s", (name, id, all, optional, wrong) => {
  it("comes from browsers only and has a closed schema", () => {
    expect(resolveEventName(name, "browser")).toMatchObject({
      ok: true,
      systemId: id,
    });
    expect(resolveEventName(name, "server")).toMatchObject({ ok: false });
    expect(valid(name, all)).toBe(true);
    for (const field of Object.keys(all)) {
      const { [field]: _, ...rest } = all;
      expect(valid(name, rest), field).toBe(optional.includes(field));
    }
    for (const part of wrong)
      expect(valid(name, { ...all, ...part }), JSON.stringify(part)).toBe(
        false,
      );
  });

  it("says how each field is cleaned", () => {
    const { fields } = systemEventRegistry.get(name)!;
    expect(Object.keys(fields!).sort()).toEqual(Object.keys(all).sort());
  });
});

it("accepts a download that only has a name", () => {
  expect(valid("#file_download", { name: "report" })).toBe(true);
  expect(valid("#file_download", { name: "report", extension: "pdf" })).toBe(
    false,
  );
});

it("only accepts an outbound address with its own host name", () => {
  const link = { url: "https://a.example/x", domain: "a.example" };
  expect(valid("#outbound_click", link)).toBe(true);
  // Servers may add fields of their own.
  expect(valid("#outbound_click", { ...link, text: "A", plan: 1 })).toBe(true);
  for (const part of [
    { domain: "b.example" },
    { url: "mailto:a@b.co" },
    { url: "https://me:pw@a.example/x" },
    { url: " https://a.example/x" },
    { url: "/x" },
    { text: "" },
  ])
    expect(valid("#outbound_click", { ...link, ...part })).toBe(false);
});

it("never returns an address too long for one property", () => {
  const path = (length: number) => "/" + "a/".repeat(length / 2 - 1) + "b";
  expect(cleanUrl(path(500))).toHaveLength(500);
  expect(cleanUrl(path(502))).toBeUndefined();
  // Cleaning can make a path longer than it was.
  expect(cleanUrl("/a@b.cc".repeat(60))).toBeUndefined();
});

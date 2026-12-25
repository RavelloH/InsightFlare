import { cleanUrl } from "@insightflare/sdk-core/privacy";
import {
  resolveEventName,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";
import { isSensitiveField } from "@insightflare/sdk-core/sensitive-fields";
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

const form = { form: "contact", action: "/contact", index: 2 };

const video = {
  provider: "youtube",
  type: "video",
  name: "intro",
  title: "Tour",
  durationMs: 1000,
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
  [
    "#form_start",
    -106,
    { ...form, hesitationMs: 100 },
    ["form", "action", "index", "hesitationMs"],
    [{ index: 0 }, { form: "" }, { hesitationMs: -1 }],
  ],
  [
    "#form_field",
    -124,
    {
      ...form,
      field: "topic",
      type: "select",
      changed: true,
      focusMs: 10,
      hesitationMs: 5,
      refocusCount: 0,
    },
    ["form", "action", "index", "hesitationMs"],
    [{ type: "password" }, { changed: "yes" }, { field: "card_number" }],
  ],
  [
    "#file_select",
    -127,
    { ...form, field: "cv", category: "document", count: 2, size: "1mb_10mb" },
    ["form", "action", "index", "field", "size"],
    [{ category: "secret" }, { count: 0 }, { size: 12 }, { name: "cv.pdf" }],
  ],
  [
    "#ui_interaction",
    -129,
    { name: "faq", type: "accordion", action: "expand", text: "Why?" },
    ["name", "text"],
    [{ type: "drawer" }, { action: "wiggle" }],
  ],
  [
    "#copy",
    -108,
    { name: "install", type: "code", text: "npm install", length: 11 },
    ["name", "text"],
    [{ length: 0 }, { type: "secret" }, { text: "x".repeat(201) }],
  ],
  ["#print", -125, { name: "invoice" }, ["name"], [{ name: "" }, { pages: 2 }]],
  [
    "#network_change",
    -126,
    { offlineMs: 5000, effectiveType: "4g" },
    ["effectiveType"],
    [{ offlineMs: 0.5 }, { effectiveType: "wifi" }, { ssid: "home" }],
  ],
  [
    "#media_start",
    -110,
    { ...video, videoId: "jNQXAC9IVRw" },
    ["name", "title", "durationMs", "videoId"],
    [
      { provider: "other" },
      { type: "audio" },
      { videoId: "824804225" },
      { src: "/a.mp4" },
      { position: 1 },
    ],
  ],
  [
    "#media_end",
    -113,
    { ...video, playedMs: 100, watchedPercent: 10, completed: false },
    ["name", "title", "durationMs", "watchedPercent"],
    [{ watchedPercent: 101 }, { playedMs: -1 }, { completed: "yes" }],
  ],
  [
    "#media_error",
    -114,
    { ...video, provider: "html5", src: "/a.mp4", error: "decode" },
    ["name", "title", "durationMs", "src"],
    [{ error: "message" }, { videoId: "jNQXAC9IVRw" }],
  ],
  [
    "#pwa_install_prompt",
    -116,
    { source: "app", outcome: "shown" },
    [],
    [{ source: "page" }, { outcome: "ignored" }],
  ],
  ["#pwa_install", -117, { source: "browser_event" }, [], [{ source: "x" }]],
  [
    "#pwa_launch",
    -118,
    { displayMode: "standalone", detection: "platform" },
    [],
    [{ displayMode: "browser" }, { url: "/" }],
  ],
  [
    "#webmcp_call",
    -109,
    {
      toolKey: "search_docs",
      outcome: "failure",
      invocation: "app_adapter",
      durationMs: 5,
      errorCode: "timeout",
    },
    ["durationMs", "errorCode"],
    [{ toolKey: "a b" }, { outcome: "success" }, { arguments: "x" }],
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
    // Players have either a file or an ID.
    const either = name.startsWith("#media_") ? ["src", "videoId"] : [];
    expect(Object.keys(fields!).sort()).toEqual(
      [...new Set([...Object.keys(all), ...either])].sort(),
    );
  });
});

it.each(["#media_pause", "#media_progress"])("no longer takes %s", (name) => {
  expect(valid(name, { provider: "html5", type: "video" })).toBe(false);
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

it("only accepts results of a form that fit together", () => {
  const submit = { form: "contact", outcome: "attempt" };
  expect(resolveEventName("#form_submit", "server").ok).toBe(false);
  for (const properties of [
    submit,
    { ...submit, outcome: "invalid", durationMs: 100 },
    { ...submit, outcome: "abandon", lastField: "topic" },
    { ...submit, outcome: "failure", reason: "server" },
    { ...submit, outcome: "success", index: 1, action: "https://a.example/f" },
  ])
    expect(valid("#form_submit", properties)).toBe(true);
  for (const part of [
    { outcome: "sent" },
    { reason: "server" },
    { lastField: "topic" },
    { outcome: "failure", reason: "tired" },
    { value: "x" },
  ])
    expect(valid("#form_submit", { ...submit, ...part })).toBe(false);
});

it("recognizes fields that must be left alone", () => {
  for (const name of [
    "password",
    "newPassword",
    "user[email]",
    "e-mail",
    "phone_number",
    "tel",
    "cc-number",
    "CVV",
    "one-time-code",
    "otp",
    "shippingAddress",
    "postal-code",
    "zip",
    "dateOfBirth",
    "national_id",
    "手机号码",
    "身份证号",
  ])
    expect(isSensitiveField(name), name).toBe(true);
  for (const name of [
    "company",
    "hotel",
    "topic",
    "comment",
    "size",
    "discard",
    "spinner",
    "promo_code",
    "公司名称",
  ])
    expect(isSensitiveField(name), name).toBe(false);
});

import type { FieldPrivacy } from "@insightflare/sdk-core/privacy";
import {
  cleanField,
  cleanIdentifier,
  cleanQuery,
  cleanText,
  cleanUrl,
  excludesPath,
} from "@insightflare/sdk-core/privacy";
import {
  cleanSystemEvent,
  SYSTEM_EVENTS,
  SystemEventRegistry,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

const PERSONAL = [
  "jane.doe@example.com",
  "ｊａｎｅ＠example.com",
  "+49 170 1234567",
  "(415) 555-2671",
  "13800138000",
  "4111-1111-1111-1111",
  "11010519491231002X",
  "123-45-6789",
  "٠١٢٣٤٥٦٧٨٩",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38",
  "sk-Ab3dE6gH9jK2mN5pQ8rS1tU4",
];

const ORDINARY = [
  "refund policy",
  "退款",
  "iphone 15 pro 256gb",
  "2026-12-24",
  "budget 2023-2024",
  "1920x1080",
  "how to use @media queries",
  "$1,299.00",
  "c++",
];

describe("field classes", () => {
  it("leaves personal data out of every class", () => {
    for (const value of PERSONAL) {
      for (const privacy of ["identifier", "pageText", "userInput"] as const)
        expect([value, privacy, cleanField(privacy, value)]).toEqual([
          value,
          privacy,
          undefined,
        ]);
      expect(cleanUrl(`/u/${encodeURIComponent(value)}/edit`)).toBe(
        "/u/:redacted/edit",
      );
    }
    expect(cleanText("Call us: +49 170 1234567 (mobile)")).toBeUndefined();
  });

  it("keeps ordinary text", () => {
    for (const value of ORDINARY) {
      expect(cleanText(value)).toBe(value);
      expect(cleanQuery(value)).toBe(value);
    }
  });

  it("comes out the same when the collector cleans it again", () => {
    const samples = [
      ...PERSONAL,
      ...ORDINARY,
      " Two\n  lines\u0000 ",
      "Long ".repeat(80),
      "🙂".repeat(300),
      "https://a:b@Example.com/a/jane@x.io?q=1#top",
      "/docs/%E9%80%80/x?q=1",
    ];
    for (const privacy of [
      "identifier",
      "url",
      "pageText",
      "userInput",
    ] satisfies FieldPrivacy[])
      for (const sample of samples) {
        const once = cleanField(privacy, sample);
        if (once !== undefined) expect(cleanField(privacy, once)).toBe(once);
      }
  });

  it("limits length by characters", () => {
    expect(cleanQuery("x y ".repeat(50))!.length).toBeLessThanOrEqual(100);
    expect(Array.from(cleanText("🙂".repeat(300))!)).toHaveLength(200);
    expect(cleanText("a".repeat(90), 64)).toHaveLength(64);
    expect(cleanText(" \n ")).toBeUndefined();
  });

  it("accepts names a developer wrote and no generated ones", () => {
    for (const name of [
      "signup",
      "pricing-card",
      "user[address]",
      "section-2",
      "hero_cta",
      "注册",
    ])
      expect(cleanIdentifier(name)).toBe(name);
    for (const name of [
      ":r1:",
      "_r_1_",
      "radix-:r3:",
      "headlessui-input-2",
      "ember123",
      "mui-12",
      "css-1a2b3c",
      "x7f9k2m4",
      "Sign up now",
      "a".repeat(65),
      "",
    ])
      expect(cleanIdentifier(name)).toBeUndefined();
  });

  it("reduces an address to where it points", () => {
    expect(
      cleanUrl("https://user:pass@example.com/files/a.pdf?token=1#p2"),
    ).toBe("https://example.com/files/a.pdf");
    expect(cleanUrl("/pricing?plan=pro")).toBe("/pricing");
    expect(cleanUrl("/blog/how-to-use-nextjs-15-with-cloudflare")).toBe(
      "/blog/how-to-use-nextjs-15-with-cloudflare",
    );
    expect(cleanUrl("github.com")).toBe("github.com");
    expect(cleanUrl("/a/%E0%A4%A")).toBe("/a/:redacted");
    for (const value of [
      "javascript:alert(1)",
      "mailto:a@b.co",
      "//evil.test/x",
      "/\\evil.test",
      "blob:https://a.b/c",
      "/" + "a".repeat(2048),
    ])
      expect(cleanUrl(value)).toBeUndefined();
  });

  it("matches excluded paths exactly or below a trailing slash", () => {
    const paths = ["/internal", "/admin/"];
    expect(
      ["/internal", "/admin/", "/admin/x"].every((p) => excludesPath(paths, p)),
    ).toBe(true);
    expect(
      ["/internals", "/admin", "/"].some((p) => excludesPath(paths, p)),
    ).toBe(false);
  });
});

describe("system event fields", () => {
  it("classifies every observation", () => {
    for (const definition of systemEventRegistry.definitions)
      if (
        definition.kind === "observation" &&
        // Retired events accept nothing.
        definition.browserProducers?.length !== 0
      )
        expect(Object.keys(definition.fields ?? {})).not.toEqual([]);
    const { fields: _, ...unclassified } = systemEventRegistry.get("#print")!;
    expect(() => new SystemEventRegistry([unclassified])).toThrow(
      "invalid_system_event_definition",
    );
    expect(SYSTEM_EVENTS.length).toBeGreaterThan(20);
  });

  it("drops what is not declared or not acceptable, and the event without a required field", () => {
    const search = systemEventRegistry.get("#site_search")!;
    expect(
      cleanSystemEvent(search, {
        query: "Jane@Example.com",
        method: "url",
        resultCount: 2,
        email: "jane@example.com",
      }),
    ).toEqual({ method: "url", resultCount: 2 });
    expect(cleanSystemEvent(search, { query: "refund" })).toBeNull();
  });
});

import {
  defaultLinkSettings,
  permitsLinkEvent,
  validLinkSettings,
} from "@insightflare/sdk-config/link-observations";
import {
  LINK_EVENTS,
  validLinkEvent,
} from "@insightflare/sdk-core/link-observations";
import { describe, expect, it } from "vitest";
describe("link observation contracts", () => {
  it("reserves exact browser identities", () => {
    expect(LINK_EVENTS.map((e) => [e.name, e.id, e.allowedSources])).toEqual([
      ["#internal_click", -121, ["browser"]],
      ["#contact_click", -122, ["browser"]],
      ["#share", -123, ["browser"]],
    ]);
  });
  it("only permits approved public paths and hosts", () => {
    const c = { paths: ["/docs"], keys: [], hosts: ["docs.example.org"] };
    const p = { path: "/docs", method: "keyboard", target: "new_tab" };
    expect(validLinkSettings("internalLinks", c)).toBe(true);
    expect(permitsLinkEvent("internalLinks", c, p)).toBe(true);
    for (const v of [
      { ...p, path: "/private" },
      { ...p, path: "/docs?token=x" },
      { ...p, host: "unlisted.example" },
      { ...p, elementKey: "user" },
      { ...p, href: "secret" },
    ])
      expect(permitsLinkEvent("internalLinks", c, v)).toBe(false);
  });
  it("never admits private contact fields or unsupported schemes", () => {
    const c = defaultLinkSettings("contactLinks");
    expect(
      permitsLinkEvent("contactLinks", c, { channel: "email", method: "link" }),
    ).toBe(true);
    for (const p of [
      { channel: "email", address: "private", method: "link" },
      { channel: "javascript", method: "link" },
    ])
      expect(permitsLinkEvent("contactLinks", c, p)).toBe(false);
  });
  it("marked share links are intent, only app can confirm", () => {
    const p = { channel: "native", method: "marked_link", action: "completed" };
    expect(validLinkEvent("shareTracking", p)).toBe(false);
    expect(validLinkEvent("shareTracking", { ...p, method: "app" })).toBe(true);
    expect(
      validLinkEvent("shareTracking", { ...p, method: "app", url: "private" }),
    ).toBe(false);
  });
});

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import Avatar from "boring-avatars";
import { describe, expect, it, vi } from "vitest";

import {
  ReferrerMeta,
  resolveVisitorAvatarSeed,
  VisitorAvatar,
  visitorDisplayName,
} from "@/components/dashboard/journeys/journey-display";
import { resolveRealtimeEventDisplayData } from "@/components/dashboard/realtime/model";
import { getMessages } from "@/lib/i18n/messages";
import { RealtimeEventSchema } from "@/schemas/realtime";

describe("visitorDisplayName", () => {
  it.each([
    ["Alice", "user-123", "Alice"],
    ["  Alice  ", "user-123", "Alice"],
    ["", "user-123", "user-123"],
    ["   ", "user-123", "user-123"],
    ["", "", "Anonymous"],
    [undefined, "", "Anonymous"],
  ] as const)(
    "uses the latest non-empty identity field (%s, %s)",
    (userName, userId, expected) => {
      expect(visitorDisplayName(userName, userId, "Anonymous")).toBe(expected);
    },
  );
});

describe("compact visitor avatar", () => {
  it("preserves all original ring colors and paths for arbitrary seeds", () => {
    const colors = ["#0f172a", "#1d4ed8", "#0f766e", "#f59e0b", "#e11d48"];
    const images = new Set<string>();
    for (const seed of [
      "",
      "anonymous",
      "访客",
      "😀",
      "polygenelubricants",
      ...Array.from({ length: 128 }, (_, i) => "visitor-" + i),
    ]) {
      const original = renderToStaticMarkup(
        createElement(Avatar, {
          name: seed || "anonymous",
          variant: "ring",
          colors,
          size: "100%",
        }),
      );
      const compact = renderToStaticMarkup(
        createElement(VisitorAvatar, { seed, className: "size-6" }),
      );
      const src = compact.match(
        /src="data:image\/svg\+xml;base64,([^"]+)"/,
      )?.[1];
      expect(src).toBeDefined();
      images.add(src!);
      const decoded = atob(src!);
      expect(decoded.match(/fill="#[\da-fA-F]+"/g)).toEqual(
        original.match(/fill="#[\da-fA-F]+"/g),
      );
      expect(decoded.match(/ d="[^"]+"/g)).toEqual(
        original.match(/ d="[^"]+"/g),
      );
      expect(compact).toContain('alt=""');
      expect(compact).toContain('aria-hidden="true"');
      expect(compact).not.toContain("<svg");
    }
    expect(images.size).toBe(5);
  });
});

describe("resolveVisitorAvatarSeed", () => {
  it.each([
    ["account-42", "browser-1", "account-42"],
    [" account-42 ", "browser-2", "account-42"],
    ["", " browser-1 ", "browser-1"],
    ["   ", "browser-1", "browser-1"],
    [undefined, "browser-1", "browser-1"],
    [null, null, "anonymous"],
    [" ", "", "anonymous"],
  ] as const)("resolves %s / %s to %s", (userId, visitorId, expected) => {
    expect(resolveVisitorAvatarSeed(userId, visitorId)).toBe(expected);
  });
  it("renders the same image for an identified user on different browsers", () => {
    const render = (visitorId: string) =>
      renderToStaticMarkup(
        createElement(VisitorAvatar, {
          seed: resolveVisitorAvatarSeed("account-42", visitorId),
          className: "size-6",
        }),
      );
    expect(render("browser-1")).toBe(render("browser-2"));
  });
});

it("uses the same identity resolution in real-time logs, never event or session ids", () => {
  const display = (userId: string, visitorId: string, id: string) =>
    resolveRealtimeEventDisplayData(
      "en",
      getMessages("en"),
      RealtimeEventSchema.parse({
        id,
        eventType: "pageview",
        eventAt: 1,
        visitId: "visit-1",
        sessionId: "session-1",
        userId,
        visitorId,
      }),
    );
  expect(display("account-42", "browser-1", "e1").avatarSeed).toBe(
    "account-42",
  );
  expect(display("account-42", "browser-2", "e2").avatarSeed).toBe(
    "account-42",
  );
  expect(display("", "browser-1", "e3").avatarSeed).toBe("browser-1");
  expect(display("", "", "e4").avatarSeed).toBe("anonymous");
});

describe("referrer icon concurrent loading", () => {
  it("shares pending loads, retries failures and releases unmounted subscribers", () => {
    const images: MockImage[] = [];
    class MockImage {
      src = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        images.push(this);
      }
    }
    vi.stubGlobal("Image", MockImage);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = (hosts: string[]) =>
      act(() =>
        root.render(
          createElement(
            "div",
            null,
            ...hosts.map((referrerHost, index) =>
              createElement(ReferrerMeta, {
                key: index,
                referrerHost,
                directLabel: "Direct",
              }),
            ),
          ),
        ),
      );
    const renderedImages = () => Array.from(host.querySelectorAll("img"));
    try {
      render(["example.com", "https://example.com/page", ""]);
      expect(images.map((image) => image.src)).toEqual([
        "https://example.com/favicon.ico",
      ]);
      expect(renderedImages()).toHaveLength(0);
      expect(host.textContent).toContain("/");
      act(() => images[0]!.onload?.());
      expect(renderedImages()).toHaveLength(2);
      expect(images[0]!.onload).toBeNull();
      expect(images[0]!.onerror).toBeNull();
      render(["other.example", "other.example", ""]);
      expect(images).toHaveLength(2);
      expect(renderedImages()).toHaveLength(0);
      act(() => images[1]!.onerror?.());
      expect(renderedImages()).toHaveLength(0);
      expect(images[1]!.onerror).toBeNull();
      render([]);
      render(["other.example", "other.example"]);
      expect(images).toHaveLength(3);
      render(["other.example"]);
      expect(images[2]!.onload).not.toBeNull();
      act(() => images[2]!.onload?.());
      expect(renderedImages()).toHaveLength(1);
      render(["abandoned.example"]);
      const abandoned = images[3]!;
      const lateLoad = abandoned.onload;
      render([]);
      expect(abandoned.onload).toBeNull();
      expect(abandoned.onerror).toBeNull();
      render(["abandoned.example"]);
      expect(images).toHaveLength(5);
      act(() => lateLoad?.());
      expect(renderedImages()).toHaveLength(0);
      act(() => images[4]!.onload?.());
      expect(renderedImages()).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

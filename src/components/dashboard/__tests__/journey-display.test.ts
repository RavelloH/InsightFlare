import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Avatar from "boring-avatars";
import { describe, expect, it } from "vitest";

import {
  VisitorAvatar,
  visitorDisplayName,
} from "@/components/dashboard/journeys/journey-display";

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

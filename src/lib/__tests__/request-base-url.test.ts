// @vitest-environment node

import { describe, expect, it } from "vitest";

import { requestBaseUrl } from "@/lib/request-base-url";

describe("requestBaseUrl", () => {
  it("returns the canonical request URL origin and ignores forwarded and host headers", () => {
    const req = new Request("https://app.example.com/some/path?query=1", {
      headers: {
        "x-forwarded-host": "untrusted.example",
        "x-forwarded-proto": "http",
        host: "spoofed-host.example",
      },
    });

    expect(requestBaseUrl(req)).toBe("https://app.example.com");
  });

  it("prefers a valid canonical publicOrigin when provided", () => {
    const req = new Request("https://worker.internal.example/path", {
      headers: {
        "x-forwarded-host": "untrusted.example",
        "x-forwarded-proto": "https",
      },
    });

    expect(requestBaseUrl(req, "https://stats.example.com")).toBe(
      "https://stats.example.com",
    );
  });

  it("falls back to request URL origin when publicOrigin is missing or invalid", () => {
    const req = new Request("https://app.example.com/path");

    expect(requestBaseUrl(req, undefined)).toBe("https://app.example.com");
    expect(requestBaseUrl(req, null)).toBe("https://app.example.com");
    expect(requestBaseUrl(req, "")).toBe("https://app.example.com");
    expect(requestBaseUrl(req, "http://insecure.example.com")).toBe(
      "https://app.example.com",
    );
    expect(requestBaseUrl(req, "https://stats.example.com/path")).toBe(
      "https://app.example.com",
    );
    expect(requestBaseUrl(req, "not-a-url")).toBe("https://app.example.com");
  });
});

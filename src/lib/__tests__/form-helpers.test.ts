import { describe, expect, it } from "vitest";

import {
  assertContentSize,
  bodyStr,
  parseBoundedRequestBody,
  parseFormBool,
  parseRequestBody,
  safeLoginNext,
  safeRedirectPath,
} from "@/lib/form-helpers";

describe("Form Validation and Parser Helpers", () => {
  describe("parseFormBool", () => {
    it("should return the fallback value for null or undefined", () => {
      expect(parseFormBool(null, true)).toBe(true);
      expect(parseFormBool(undefined, false)).toBe(false);
      expect(parseFormBool(undefined)).toBe(false); // Default fallback false
    });

    it("should return the boolean directly if input is already boolean", () => {
      expect(parseFormBool(true)).toBe(true);
      expect(parseFormBool(false)).toBe(false);
    });

    it("should parse truthy string values as true regardless of casing/spacing", () => {
      expect(parseFormBool("1")).toBe(true);
      expect(parseFormBool("true")).toBe(true);
      expect(parseFormBool("  TRUE  ")).toBe(true);
      expect(parseFormBool("on")).toBe(true);
      expect(parseFormBool("yes")).toBe(true);
      expect(parseFormBool("YES")).toBe(true);
    });

    it("should parse other string values as false", () => {
      expect(parseFormBool("0")).toBe(false);
      expect(parseFormBool("false")).toBe(false);
      expect(parseFormBool("off")).toBe(false);
      expect(parseFormBool("no")).toBe(false);
      expect(parseFormBool("hello")).toBe(false);
    });
  });

  describe("safeRedirectPath", () => {
    it("should allow relative paths that start with a single slash", () => {
      expect(safeRedirectPath("/app")).toBe("/app");
      expect(safeRedirectPath("/dashboard/settings?tab=profile")).toBe(
        "/dashboard/settings?tab=profile",
      );
    });

    it("should reject double-slashed paths to prevent protocol-relative open redirects", () => {
      expect(safeRedirectPath("//evil.com", "/app")).toBe("/app");
      expect(safeRedirectPath("///evil.com")).toBe("/app");
    });

    it("should reject absolute URLs to prevent external open redirects", () => {
      expect(safeRedirectPath("https://evil.com/app", "/fallback")).toBe(
        "/fallback",
      );
      expect(safeRedirectPath("http://evil.com")).toBe("/app");
      expect(safeRedirectPath("javascript:alert(1)")).toBe("/app");
    });

    it("should fall back for empty, whitespace, or invalid entries", () => {
      expect(safeRedirectPath("")).toBe("/app");
      expect(safeRedirectPath("   ")).toBe("/app");
      expect(safeRedirectPath(null as any)).toBe("/app");
      expect(safeRedirectPath(undefined as any)).toBe("/app");
    });
  });

  describe("parseRequestBody", () => {
    it("should parse JSON bodies if Content-Type matches application/json", async () => {
      const payload = { siteId: "456", enabled: true };
      const request = new Request("http://localhost/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const parsed = await parseRequestBody(request);
      expect(parsed).toEqual(payload);
    });

    it("should parse FormData bodies if Content-Type is multipart/form-data or urlencoded", async () => {
      const formData = new FormData();
      formData.append("siteId", "789");
      formData.append("enabled", "true");

      const request = new Request("http://localhost/api", {
        method: "POST",
        body: formData,
      });

      const parsed = await parseRequestBody(request);
      expect(parsed).toEqual({
        siteId: "789",
        enabled: "true", // FormData parses fields as strings
      });
    });
  });

  describe("parseBoundedRequestBody", () => {
    function makeStreamingRequest(
      chunks: Uint8Array[],
      headers: Record<string, string>,
      onCancel?: () => void,
    ): Request {
      let index = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks[index++];
          if (!next) {
            controller.close();
            return;
          }
          controller.enqueue(next);
        },
        cancel() {
          onCancel?.();
        },
      });
      return {
        headers: new Headers(headers),
        body: stream,
      } as unknown as Request;
    }

    it("parses valid JSON, urlencoded, and multipart/form-data within the byte limit", async () => {
      const jsonReq = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ username: "admin", password: "secret" }),
      });
      await expect(parseBoundedRequestBody(jsonReq, 1024)).resolves.toEqual({
        ok: true,
        body: { username: "admin", password: "secret" },
      });

      const urlencodedReq = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "username=admin&password=secret&next=%2Fapp",
      });
      await expect(
        parseBoundedRequestBody(urlencodedReq, 1024),
      ).resolves.toEqual({
        ok: true,
        body: { username: "admin", password: "secret", next: "/app" },
      });

      const formData = new FormData();
      formData.append("username", "admin");
      formData.append("password", "secret");
      const multipartReq = new Request("http://localhost/api", {
        method: "POST",
        body: formData,
      });
      await expect(
        parseBoundedRequestBody(multipartReq, 1024),
      ).resolves.toEqual({
        ok: true,
        body: { username: "admin", password: "secret" },
      });
    });

    it("accepts a payload at the exact maxSize boundary", async () => {
      const prefix = '{"v":"';
      const suffix = '"}';
      const maxSize = 64;
      const value = "a".repeat(maxSize - prefix.length - suffix.length);
      const raw = `${prefix}${value}${suffix}`;
      expect(new TextEncoder().encode(raw).byteLength).toBe(maxSize);

      const req = makeStreamingRequest([new TextEncoder().encode(raw)], {
        "content-type": "application/json",
      });
      await expect(parseBoundedRequestBody(req, maxSize)).resolves.toEqual({
        ok: true,
        body: { v: value },
      });
    });

    it("rejects oversized streams with missing or understated Content-Length and cancels the stream", async () => {
      let cancelled = false;
      const missingClReq = makeStreamingRequest(
        [new Uint8Array(40), new Uint8Array(25), new Uint8Array(100)],
        { "content-type": "application/json" },
        () => {
          cancelled = true;
        },
      );
      await expect(parseBoundedRequestBody(missingClReq, 64)).resolves.toEqual({
        ok: false,
        reason: "too_large",
      });
      expect(cancelled).toBe(true);

      let understatedCancelled = false;
      const understatedClReq = makeStreamingRequest(
        [new Uint8Array(32), new Uint8Array(33), new Uint8Array(100)],
        { "content-type": "application/json", "content-length": "10" },
        () => {
          understatedCancelled = true;
        },
      );
      await expect(
        parseBoundedRequestBody(understatedClReq, 64),
      ).resolves.toEqual({
        ok: false,
        reason: "too_large",
      });
      expect(understatedCancelled).toBe(true);
    });

    it("returns invalid_body for empty, malformed, non-object, invalid UTF-8, or unsupported payloads", async () => {
      const emptyReq = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      await expect(parseBoundedRequestBody(emptyReq, 1024)).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const truncatedJson = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"username":"admin"',
      });
      await expect(
        parseBoundedRequestBody(truncatedJson, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const jsonArray = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '["admin"]',
      });
      await expect(parseBoundedRequestBody(jsonArray, 1024)).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const invalidUtf8Json = makeStreamingRequest(
        [new Uint8Array([0xff, 0xfe])],
        { "content-type": "application/json" },
      );
      await expect(
        parseBoundedRequestBody(invalidUtf8Json, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const invalidUtf8Form = makeStreamingRequest(
        [new Uint8Array([0xff, 0xfe])],
        { "content-type": "application/x-www-form-urlencoded" },
      );
      await expect(
        parseBoundedRequestBody(invalidUtf8Form, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const invalidMultipart = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "multipart/form-data" },
        body: "--not-a-valid-multipart-body",
      });
      await expect(
        parseBoundedRequestBody(invalidMultipart, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const unsupportedCt = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello",
      });
      await expect(
        parseBoundedRequestBody(unsupportedCt, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });

      const erroredStreamReq = {
        headers: new Headers({ "content-type": "application/json" }),
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("stream read failed"));
          },
        }),
      } as unknown as Request;
      await expect(
        parseBoundedRequestBody(erroredStreamReq, 1024),
      ).resolves.toEqual({
        ok: false,
        reason: "invalid_body",
      });
    });

    it("supports allowEmpty and fallbackJsonWithoutContentType when requested", async () => {
      const emptyReq = new Request("http://localhost/api", { method: "POST" });
      await expect(
        parseBoundedRequestBody(emptyReq, 1024, {
          allowEmpty: true,
          fallbackJsonWithoutContentType: true,
        }),
      ).resolves.toEqual({ ok: true, body: {} });

      const whitespaceJson = new Request("http://localhost/api", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "   ",
      });
      await expect(
        parseBoundedRequestBody(whitespaceJson, 1024, { allowEmpty: true }),
      ).resolves.toEqual({ ok: true, body: {} });

      const noCtJson = new Request("http://localhost/api", {
        method: "POST",
        body: JSON.stringify({ next: "/en/app" }),
      });
      await expect(
        parseBoundedRequestBody(noCtJson, 1024, {
          allowEmpty: true,
          fallbackJsonWithoutContentType: true,
        }),
      ).resolves.toEqual({ ok: true, body: { next: "/en/app" } });
    });
  });

  describe("bodyStr", () => {
    it("should extract string values, coerce numbers, and trim whitespace", () => {
      const body = {
        name: "  Ravelloh  ",
        port: 3000,
        empty: null,
      };

      expect(bodyStr(body, "name")).toBe("Ravelloh");
      expect(bodyStr(body, "port")).toBe("3000");
      expect(bodyStr(body, "empty")).toBe("");
      expect(bodyStr(body, "missing")).toBe("");
    });
  });

  describe("assertContentSize", () => {
    it("rejects a request whose declared body is too large", () => {
      const response = assertContentSize(
        {
          headers: new Headers({ "content-length": "1025" }),
        } as Request,
        1024,
      );

      expect(response?.status).toBe(413);
      expect(response?.headers.get("content-type")).toBe("application/json");
    });

    it("ignores a non-numeric content length", () => {
      const response = assertContentSize(
        {
          headers: new Headers({ "content-length": "not-a-number" }),
        } as Request,
        1024,
      );

      expect(response).toBeNull();
    });
  });
});

describe("safeLoginNext", () => {
  it("preserves local OAuth continuation and rejects external or ambiguous navigation", () => {
    const next = "/authorize?client_id=abc&state=a%2Fb%2B%23";
    expect(safeLoginNext(next)).toBe(next);
    for (const bad of [
      "//evil.example",
      "/\\evil.example",
      "/a/../login",
      "/a/..//evil.example",
      "/zh/login?next=/app",
      "/%2f%2fevil.example",
      "/app#fragment",
      "/app\n",
      "/" + "a".repeat(4107),
    ])
      expect(safeLoginNext(bad, "/fallback")).toBe("/fallback");
  });
});

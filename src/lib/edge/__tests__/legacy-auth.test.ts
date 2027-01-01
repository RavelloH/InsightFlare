import { beforeEach, describe, expect, it, vi } from "vitest";

import { handleAuthLoginAdmin } from "@/lib/edge/admin/users/handlers";
import {
  handleLegacyAuthLogin,
  handleLegacyAuthLogout,
} from "@/lib/edge/auth/legacy-auth";
import { readLoginTurnstileRuntimeConfig } from "@/lib/edge/auth/login-turnstile-runtime";
import { decryptLoginTurnstileSecret } from "@/lib/edge/auth/secret-encryption";
import { verifyTurnstileToken } from "@/lib/edge/auth/turnstile-siteverify";
import { BODY_SIZE_LIMITS } from "@/lib/form-helpers";
vi.mock("@/lib/edge/admin/users/handlers", () => ({
  handleAuthLoginAdmin: vi.fn(),
}));
vi.mock("@/lib/edge/auth/login-turnstile-runtime", () => ({
  readLoginTurnstileRuntimeConfig: vi.fn(),
}));
vi.mock("@/lib/edge/auth/secret-encryption", () => ({
  decryptLoginTurnstileSecret: vi.fn(),
}));
vi.mock("@/lib/edge/auth/turnstile-siteverify", () => ({
  verifyTurnstileToken: vi.fn(),
}));
// The issued token is bound to the account row read after login.
const sessionUserRow = {
  id: "user-1",
  username: "admin",
  name: "Admin",
  systemRole: "admin",
  passwordHash: "stored-hash",
};
const env = {
  MAIN_SECRET: "test-main-secret",
  DB: {
    prepare: () => ({
      bind: () => ({ first: async () => sessionUserRow }),
    }),
  },
};
function jsonRequest(path: string, body: Record<string, unknown>): Request {
  return new Request(`https://app.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.test",
    },
    body: JSON.stringify(body),
  });
}
async function responseJson(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}
function errorCode(body: Record<string, unknown>): string {
  const error = body.error;
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
}
describe("legacy auth edge adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(handleAuthLoginAdmin).mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          user: {
            id: "user-1",
            username: "admin",
            name: "Admin",
            systemRole: "admin",
          },
          teams: [],
        },
      }),
    );
    vi.mocked(readLoginTurnstileRuntimeConfig).mockResolvedValue(null);
    vi.mocked(decryptLoginTurnstileSecret).mockResolvedValue(
      "turnstile-secret",
    );
    vi.mocked(verifyTurnstileToken).mockResolvedValue({
      ok: true,
      hostname: "app.test",
    });
  });

  it("logs in through the private auth handler and sets the legacy cookie", async () => {
    const response = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
        next: "/app/team",
      }),
      env as any,
    );
    const body = await responseJson(response);

    expect(response.status).toBe(200);
    expect(body.data).toEqual({ next: "/app/team" });
    expect(response.headers.get("set-cookie")).toContain("if_session=");
    expect(handleAuthLoginAdmin).toHaveBeenCalledWith(expect.any(Request), env);
  });

  it("maps legacy auth validation, credential, and logout branches", async () => {
    const invalid = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", { username: "a", password: "" }),
      env as any,
    );
    expect(invalid.status).toBe(400);

    vi.mocked(handleAuthLoginAdmin).mockResolvedValueOnce(
      Response.json({ ok: false }, { status: 401 }),
    );
    const denied = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "wrong",
        next: "https://evil.test",
      }),
      env as any,
    );
    expect(denied.status).toBe(401);

    const logout = handleLegacyAuthLogout(
      new Request("https://app.test/api/public/session", { method: "POST" }),
    );
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("maps legacy auth upstream failures and malformed success payloads", async () => {
    vi.mocked(handleAuthLoginAdmin).mockResolvedValueOnce(
      new Response("service unavailable", { status: 503 }),
    );
    const unavailable = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
      }),
      env as any,
    );
    expect(unavailable.status).toBe(503);

    vi.mocked(handleAuthLoginAdmin).mockResolvedValueOnce(
      new Response("not json", { status: 200 }),
    );
    const invalidJson = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
      }),
      env as any,
    );
    expect(invalidJson.status).toBe(502);

    vi.mocked(handleAuthLoginAdmin).mockResolvedValueOnce(
      Response.json({ ok: true, data: {} }),
    );
    const missingUser = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
      }),
      env as any,
    );
    expect(missingUser.status).toBe(502);
  });

  it("requires Turnstile before calling the password verifier when enabled", async () => {
    vi.mocked(readLoginTurnstileRuntimeConfig).mockResolvedValueOnce({
      enabled: true,
      siteKey: "0xsite",
      mode: "invisible",
      secretKeyEncrypted: "encrypted",
      updatedAt: 1,
    });

    const response = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
      }),
      env as any,
    );
    const body = await responseJson(response);

    expect(response.status).toBe(400);
    expect(errorCode(body)).toBe("turnstile_required");
    expect(handleAuthLoginAdmin).not.toHaveBeenCalled();
  });

  it("rejects failed Turnstile verification before password verification", async () => {
    vi.mocked(readLoginTurnstileRuntimeConfig).mockResolvedValueOnce({
      enabled: true,
      siteKey: "0xsite",
      mode: "invisible",
      secretKeyEncrypted: "encrypted",
      updatedAt: 1,
    });
    vi.mocked(verifyTurnstileToken).mockResolvedValueOnce({
      ok: false,
      reason: "siteverify_failed",
      errorCodes: [],
    });

    const response = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
        turnstileToken: "token",
      }),
      env as any,
    );
    const body = await responseJson(response);

    expect(response.status).toBe(400);
    expect(errorCode(body)).toBe("turnstile_failed");
    expect(handleAuthLoginAdmin).not.toHaveBeenCalled();
  });

  it("continues login after successful Turnstile verification", async () => {
    vi.mocked(readLoginTurnstileRuntimeConfig).mockResolvedValueOnce({
      enabled: true,
      siteKey: "0xsite",
      mode: "invisible",
      secretKeyEncrypted: "encrypted",
      updatedAt: 1,
    });

    const response = await handleLegacyAuthLogin(
      jsonRequest("/api/public/session", {
        username: "admin",
        password: "secret",
        turnstileToken: "token",
      }),
      env as any,
    );

    expect(response.status).toBe(200);
    expect(decryptLoginTurnstileSecret).toHaveBeenCalledWith(env, "encrypted");
    expect(verifyTurnstileToken).toHaveBeenCalledWith(
      expect.objectContaining({
        secret: "turnstile-secret",
        token: "token",
        expectedHostname: "app.test",
      }),
    );
    expect(handleAuthLoginAdmin).toHaveBeenCalled();
  });

  it("rejects streaming login bodies over BODY_SIZE_LIMITS.LOGIN when Content-Length is missing or understated", async () => {
    const encoder = new TextEncoder();

    const makeStreamedLoginRequest = (
      chunks: Uint8Array[],
      extraHeaders: Record<string, string> = {},
      onCancel?: () => void,
    ) => {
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
      return new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.test",
          ...extraHeaders,
        },
        body: stream,
        duplex: "half",
      } as RequestInit);
    };

    let missingCancelled = false;
    const missingClResponse = await handleLegacyAuthLogin(
      makeStreamedLoginRequest(
        [
          encoder.encode("a".repeat(BODY_SIZE_LIMITS.LOGIN)),
          encoder.encode("b"),
          encoder.encode("c".repeat(1024)),
        ],
        {},
        () => {
          missingCancelled = true;
        },
      ),
      env as any,
    );
    expect(missingClResponse.status).toBe(413);
    await expect(missingClResponse.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });
    expect(missingCancelled).toBe(true);

    let understatedCancelled = false;
    const understatedClResponse = await handleLegacyAuthLogin(
      makeStreamedLoginRequest(
        [
          encoder.encode("a".repeat(BODY_SIZE_LIMITS.LOGIN)),
          encoder.encode("b"),
        ],
        { "content-length": "16" },
        () => {
          understatedCancelled = true;
        },
      ),
      env as any,
    );
    expect(understatedClResponse.status).toBe(413);
    await expect(understatedClResponse.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });
    expect(understatedCancelled).toBe(true);
    expect(handleAuthLoginAdmin).not.toHaveBeenCalled();
  });

  it("returns HTTP 400 with structured error code for malformed JSON or FormData login bodies", async () => {
    const truncatedJson = new Request("https://app.test/api/public/session", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.test",
      },
      body: '{"username":"admin"',
    });
    const jsonResponse = await handleLegacyAuthLogin(truncatedJson, env as any);
    const jsonBody = await responseJson(jsonResponse);
    expect(jsonResponse.status).toBe(400);
    expect(errorCode(jsonBody)).toBe("invalid_body");

    const invalidFormData = new Request("https://app.test/api/public/session", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data",
        origin: "https://app.test",
      },
      body: "--broken-multipart",
    });
    const formResponse = await handleLegacyAuthLogin(
      invalidFormData,
      env as any,
    );
    const formBody = await responseJson(formResponse);
    expect(formResponse.status).toBe(400);
    expect(errorCode(formBody)).toBe("invalid_body");
    expect(handleAuthLoginAdmin).not.toHaveBeenCalled();
  });

  it("authenticates a valid boundary-sized JSON login request", async () => {
    const base = {
      username: "admin",
      password: "secret",
      next: "/app",
      pad: "",
    };
    const padLength = BODY_SIZE_LIMITS.LOGIN - JSON.stringify(base).length;
    const boundaryJson = JSON.stringify({
      ...base,
      pad: "x".repeat(padLength),
    });
    expect(new TextEncoder().encode(boundaryJson).byteLength).toBe(
      BODY_SIZE_LIMITS.LOGIN,
    );
    const boundaryRes = await handleLegacyAuthLogin(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.test",
        },
        body: boundaryJson,
      }),
      env as any,
    );
    expect(boundaryRes.status).toBe(200);
    expect(handleAuthLoginAdmin).toHaveBeenCalledTimes(1);
  });

  it("authenticates a valid application/x-www-form-urlencoded login request", async () => {
    const urlencodedRes = await handleLegacyAuthLogin(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://app.test",
        },
        body: new URLSearchParams({
          username: "admin",
          password: "secret",
          next: "/app/team",
        }),
      }),
      env as any,
    );
    expect(urlencodedRes.status).toBe(200);
    expect(handleAuthLoginAdmin).toHaveBeenCalledTimes(1);
  });

  it("authenticates a valid multipart/form-data login request", async () => {
    const formData = new FormData();
    formData.append("username", "admin");
    formData.append("password", "secret");
    formData.append("next", "/app/sites");
    const multipartRes = await handleLegacyAuthLogin(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: { origin: "https://app.test" },
        body: formData,
      }),
      env as any,
    );
    expect(multipartRes.status).toBe(200);
    expect(handleAuthLoginAdmin).toHaveBeenCalledTimes(1);
  });
});

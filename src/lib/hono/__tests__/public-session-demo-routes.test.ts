// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";

import { BODY_SIZE_LIMITS } from "@/lib/form-helpers";

function makeChunkedDemoLoginRequest(
  chunks: Uint8Array[],
  extraHeaders: Record<string, string> = {},
  hooks?: {
    onCancel?: () => void | Promise<void>;
    onPull?: (index: number) => void;
    failAtPull?: number;
  },
): Request {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (hooks?.failAtPull !== undefined && index === hooks.failAtPull) {
        controller.error(new Error("stream read failed"));
        return;
      }
      hooks?.onPull?.(index);
      const next = chunks[index++];
      if (!next) {
        controller.close();
        return;
      }
      controller.enqueue(next);
    },
    cancel() {
      return hooks?.onCancel?.();
    },
  });
  return new Request("https://app.test/api/public/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
}

describe("demo public session route", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("returns the demo session over HTTP without reading D1", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.resetModules();
    const { Hono } = await import("hono");
    const { publicSessionRoutes } =
      await import("@/lib/hono/routes/public/session");
    const app = new Hono();
    app.route("/api/public/session", publicSessionRoutes);
    const prepare = vi.fn(() => {
      throw new Error("D1 must not be used for demo login");
    });

    const response = await app.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "demo",
          password: "demo",
          next: "/en/app",
        }),
      }),
      { DB: { prepare } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain(
      "if_session=demo-token",
    );
    expect(await response.json()).toMatchObject({
      ok: true,
      data: {
        next: "/en/app",
        user: { id: "demo-user-001" },
        teams: [{ id: "demo-team-001" }],
      },
    });
    expect(prepare).not.toHaveBeenCalled();
  }, 15_000);

  it("preserves valid empty demo credentials and exact 16 KiB boundary payloads on the real mounted app", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.resetModules();
    const { apiApp } = await import("@/lib/hono/app");
    const prepare = vi.fn(() => {
      throw new Error("D1 must not be used for demo login");
    });
    const env = { DB: { prepare } } as any;
    const execCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any;

    const noBodyRes = await apiApp.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
      }),
      env,
      execCtx,
    );
    expect(noBodyRes.status).toBe(200);
    expect(noBodyRes.headers.get("set-cookie")).toContain(
      "if_session=demo-token",
    );
    expect(await noBodyRes.json()).toMatchObject({
      ok: true,
      data: { next: "/app", user: { id: "demo-user-001" } },
    });

    const emptyJsonRes = await apiApp.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      }),
      env,
      execCtx,
    );
    expect(emptyJsonRes.status).toBe(200);
    expect(emptyJsonRes.headers.get("set-cookie")).toContain(
      "if_session=demo-token",
    );

    const emptyCredsRes = await apiApp.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "", password: "", next: "/en/app" }),
      }),
      env,
      execCtx,
    );
    expect(emptyCredsRes.status).toBe(200);
    expect(await emptyCredsRes.json()).toMatchObject({
      ok: true,
      data: { next: "/en/app" },
    });

    const base = { username: "", password: "", next: "/en/app", pad: "" };
    const padLength = BODY_SIZE_LIMITS.LOGIN - JSON.stringify(base).length;
    const boundaryBody = JSON.stringify({
      ...base,
      pad: "x".repeat(padLength),
    });
    expect(new TextEncoder().encode(boundaryBody).byteLength).toBe(
      BODY_SIZE_LIMITS.LOGIN,
    );
    const boundaryRes = await apiApp.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: boundaryBody,
      }),
      env,
      execCtx,
    );
    expect(boundaryRes.status).toBe(200);
    expect(boundaryRes.headers.get("set-cookie")).toContain(
      "if_session=demo-token",
    );
    expect(prepare).not.toHaveBeenCalled();
  }, 15_000);

  it("returns HTTP 413 and cancels streams for oversized Demo login payloads with declared, missing, or misleading Content-Length", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.resetModules();
    const { apiApp } = await import("@/lib/hono/app");
    const encoder = new TextEncoder();
    const env = {} as any;
    const execCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any;

    const declaredOversizeRes = await apiApp.fetch(
      new Request("https://app.test/api/public/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(BODY_SIZE_LIMITS.LOGIN + 1),
        },
        body: JSON.stringify({ pad: "a".repeat(BODY_SIZE_LIMITS.LOGIN + 16) }),
      }),
      env,
      execCtx,
    );
    expect(declaredOversizeRes.status).toBe(413);
    expect(declaredOversizeRes.headers.get("set-cookie")).toBeNull();
    await expect(declaredOversizeRes.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });

    let missingCancelled = false;
    let missingPulledAfterCap = false;
    const missingClRes = await apiApp.fetch(
      makeChunkedDemoLoginRequest(
        [
          encoder.encode("a".repeat(BODY_SIZE_LIMITS.LOGIN)),
          encoder.encode("b"),
          encoder.encode("c".repeat(1024)),
        ],
        {},
        {
          onCancel: () => {
            missingCancelled = true;
          },
          onPull: (idx) => {
            if (idx >= 2) missingPulledAfterCap = true;
          },
        },
      ),
      env,
      execCtx,
    );
    expect(missingClRes.status).toBe(413);
    expect(missingClRes.headers.get("set-cookie")).toBeNull();
    await expect(missingClRes.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });
    expect(missingCancelled).toBe(true);
    expect(missingPulledAfterCap).toBe(false);

    let misleadingCancelled = false;
    const misleadingClRes = await apiApp.fetch(
      makeChunkedDemoLoginRequest(
        [
          encoder.encode("a".repeat(BODY_SIZE_LIMITS.LOGIN - 10)),
          encoder.encode("b".repeat(11)),
          encoder.encode("c".repeat(1024)),
        ],
        { "content-length": "16" },
        {
          onCancel: () => {
            misleadingCancelled = true;
          },
        },
      ),
      env,
      execCtx,
    );
    expect(misleadingClRes.status).toBe(413);
    expect(misleadingClRes.headers.get("set-cookie")).toBeNull();
    await expect(misleadingClRes.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });
    expect(misleadingCancelled).toBe(true);
  }, 15_000);

  it("returns controlled safe responses when the Demo login stream reader or cancellation rejects", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.resetModules();
    const { apiApp } = await import("@/lib/hono/app");
    const encoder = new TextEncoder();
    const env = {} as any;
    const execCtx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any;

    const cancelRejectRes = await apiApp.fetch(
      makeChunkedDemoLoginRequest(
        [
          encoder.encode("a".repeat(BODY_SIZE_LIMITS.LOGIN)),
          encoder.encode("b"),
        ],
        {},
        {
          onCancel: () => Promise.reject(new Error("cancel failed")),
        },
      ),
      env,
      execCtx,
    );
    expect(cancelRejectRes.status).toBe(413);
    expect(cancelRejectRes.headers.get("set-cookie")).toBeNull();
    await expect(cancelRejectRes.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.LOGIN,
    });

    const readRejectRes = await apiApp.fetch(
      makeChunkedDemoLoginRequest(
        [encoder.encode('{"username":"demo"')],
        {},
        { failAtPull: 0 },
      ),
      env,
      execCtx,
    );
    expect(readRejectRes.status).toBe(400);
    expect(readRejectRes.headers.get("set-cookie")).toBeNull();
    expect(await readRejectRes.json()).toMatchObject({
      ok: false,
      error: { code: "invalid_body" },
    });
  }, 15_000);
});

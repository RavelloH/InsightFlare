import { readBoundedBody } from "@/lib/api-v1/application/request-budget";

export function parseFormBool(value: unknown, fallback = false): boolean {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "on" ||
    normalized === "yes"
  );
}

/** Same-origin login continuation; query parameters remain opaque. */
export function safeLoginNext(value: unknown, fallback = "/app"): string {
  if (
    typeof value !== "string" ||
    value.length > 4106 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    Array.from(value).some(
      (c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || c === "\\",
    )
  )
    return fallback;
  try {
    const origin = "https://login.invalid";
    const url = new URL(value, origin);
    const pathname = url.pathname.replace(/\/+$/, "");
    if (
      url.origin !== origin ||
      url.pathname.startsWith("//") ||
      url.hash ||
      /%(?:2f|5c|00)/i.test(url.pathname) ||
      pathname === "/login" ||
      pathname.endsWith("/login")
    )
      return fallback;
    return value;
  } catch {
    return fallback;
  }
}

export function safeRedirectPath(
  input: FormDataEntryValue | null | string | undefined,
  fallback = "/app",
): string {
  const raw = String(input || "").trim();
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;
  return raw;
}

/**
 * Parse request body as a Record regardless of Content-Type.
 * Supports both JSON and FormData submissions.
 */
export async function parseRequestBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    return (await request.json()) as Record<string, unknown>;
  }
  const formData = await request.formData();
  const result: Record<string, unknown> = {};
  formData.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

export type BoundedRequestBodyResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly reason: "too_large" | "invalid_body" };

export interface ParseBoundedRequestBodyOptions {
  readonly allowEmpty?: boolean;
  readonly fallbackJsonWithoutContentType?: boolean;
}

/**
 * Read and parse a request body within maxSize bytes.
 * Supports application/json, application/x-www-form-urlencoded, and multipart/form-data.
 */
export async function parseBoundedRequestBody(
  request: Request,
  maxSize: number,
  options?: ParseBoundedRequestBodyOptions,
): Promise<BoundedRequestBodyResult> {
  let bounded: Awaited<ReturnType<typeof readBoundedBody>>;
  try {
    bounded = await readBoundedBody(request, maxSize);
  } catch {
    return { ok: false, reason: "invalid_body" };
  }
  if (!bounded.ok) {
    if (bounded.reason === "too_large") {
      return { ok: false, reason: "too_large" };
    }
    if (options?.allowEmpty) {
      return { ok: true, body: {} };
    }
    return { ok: false, reason: "invalid_body" };
  }

  const rawContentType = request.headers.get("content-type") || "";
  const ct = rawContentType.toLowerCase();

  if (
    ct.includes("application/json") ||
    (options?.fallbackJsonWithoutContentType &&
      (ct.trim().length === 0 || ct.startsWith("text/plain")))
  ) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        bounded.bytes,
      );
      if (options?.allowEmpty && text.trim().length === 0) {
        return { ok: true, body: {} };
      }
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "invalid_body" };
      }
      return { ok: true, body: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, reason: "invalid_body" };
    }
  }

  if (ct.includes("application/x-www-form-urlencoded")) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        bounded.bytes,
      );
      const params = new URLSearchParams(text);
      const result: Record<string, unknown> = {};
      params.forEach((value, key) => {
        result[key] = value;
      });
      return { ok: true, body: result };
    } catch {
      return { ok: false, reason: "invalid_body" };
    }
  }

  if (ct.includes("multipart/form-data")) {
    try {
      const formData = await new Response(new Uint8Array(bounded.bytes), {
        headers: { "content-type": rawContentType },
      }).formData();
      const result: Record<string, unknown> = {};
      formData.forEach((value, key) => {
        result[key] = value;
      });
      return { ok: true, body: result };
    } catch {
      return { ok: false, reason: "invalid_body" };
    }
  }

  return { ok: false, reason: "invalid_body" };
}

/** Safely read a string field from the parsed body. */
export function bodyStr(body: Record<string, unknown>, key: string): string {
  return String(body[key] ?? "").trim();
}

// Body 大小限制常量
export const BODY_SIZE_LIMITS = {
  COLLECT: 48 * 1024, // 48KB - 采集端
  LOGIN: 16 * 1024, // Bounded login continuation plus security token
  ADMIN_API: 256 * 1024, // 256KB - 管理 API
} as const;

export function payloadTooLargeResponse(maxSize: number): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: "Payload Too Large",
      maxSize,
    }),
    {
      status: 413,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * 检查请求 body 大小是否超过限制
 * @param request - 请求对象
 * @param maxSize - 最大允许的字节数
 * @returns 如果超过限制返回错误响应，否则返回 null
 */
export function assertContentSize(
  request: Request,
  maxSize: number,
): Response | null {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const size = Number(contentLength);
    if (Number.isFinite(size) && size > maxSize) {
      return payloadTooLargeResponse(maxSize);
    }
  }
  return null;
}

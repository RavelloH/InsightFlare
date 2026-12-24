import { SESSION_COOKIE, SESSION_DURATION_SECONDS } from "@/lib/constants";
import {
  compileD1Query,
  eq,
  filter,
  limit,
  param,
  project,
  scan,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import { createAccessDatabaseClient } from "@/lib/edge/runtime/d1-overload";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import { memoizeRequestRead } from "@/lib/edge/runtime/request-read-cache";
import type { Env } from "@/lib/edge/types";
import { dashboardSessionSecret } from "@/lib/secrets";

export type EdgeSystemRole = "admin" | "user";

export interface EdgeSessionClaims {
  userId: string;
  username: string;
  displayName: string;
  systemRole: EdgeSystemRole;
  exp: number;
  /** Fingerprint of the credential that issued the token; see requireSession. */
  credentialVersion?: string;
}

export interface SessionUserRecord {
  id: string;
  username: string | null;
  name: string | null;
  systemRole: EdgeSystemRole;
  passwordHash: string | null;
}

// The secret is deployment configuration, so this cache cannot grow from
// request input. Cache the import promise to also coalesce concurrent starts.
const sessionHmacKeyCache = new Map<string, Promise<CryptoKey>>();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function sessionHmacKey(env: Env): Promise<CryptoKey> {
  const secret = await dashboardSessionSecret(env);
  if (!secret) {
    throw new Error(
      "MAIN_SECRET or DAILY_SALT_SECRET is required for sessions",
    );
  }
  let keyPromise = sessionHmacKeyCache.get(secret);
  if (!keyPromise) {
    keyPromise = crypto.subtle.importKey(
      "raw",
      toBuffer(bytes(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    sessionHmacKeyCache.set(secret, keyPromise);
  }
  try {
    return await keyPromise;
  } catch (error) {
    if (sessionHmacKeyCache.get(secret) === keyPromise) {
      sessionHmacKeyCache.delete(secret);
    }
    throw error;
  }
}

function bytes(input: string): Uint8Array {
  return textEncoder.encode(input);
}

function toBuffer(input: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(input.length);
  out.set(input);
  return out.buffer;
}

function base64UrlEncode(input: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < input.length; i += 1) {
    binary += String.fromCharCode(input[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Uint8Array {
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") +
    "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function verifyHmacSha256(
  message: string,
  signature: Uint8Array,
  key: CryptoKey,
): Promise<boolean> {
  return crypto.subtle.verify(
    "HMAC",
    key,
    toBuffer(signature),
    toBuffer(bytes(message)),
  );
}

function extractBearerToken(request: Request): string {
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function extractCookieToken(request: Request): string {
  const cookie = request.headers.get("cookie") || "";
  if (!cookie) return "";
  const parts = cookie.split(";");
  for (const part of parts) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === "if_session") {
      try {
        return decodeURIComponent(rawValue.join("="));
      } catch {
        return rawValue.join("=");
      }
    }
  }
  return "";
}

export function extractSessionToken(request: Request): string {
  return extractBearerToken(request) || extractCookieToken(request);
}

export async function verifySessionToken(
  token: string,
  env: Env,
): Promise<EdgeSessionClaims | null> {
  if (!token || token.length < 20) return null;
  const [payloadPart, signaturePart] = token.split(".");
  if (!payloadPart || !signaturePart) return null;

  const key = await sessionHmacKey(env);
  let actualSig: Uint8Array;
  try {
    actualSig = base64UrlDecode(signaturePart);
  } catch {
    return null;
  }
  if (!(await verifyHmacSha256(payloadPart, actualSig, key))) return null;

  let parsed: unknown;
  try {
    const payloadJson = textDecoder.decode(base64UrlDecode(payloadPart));
    parsed = JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const maybe = parsed as Partial<EdgeSessionClaims>;
  const userId = String(maybe.userId || "");
  const username = String(maybe.username || "");
  const displayName = String(maybe.displayName || "");
  const systemRole: EdgeSystemRole =
    maybe.systemRole === "admin" ? "admin" : "user";
  const exp = Number(maybe.exp || 0);
  if (!userId || !username || !Number.isFinite(exp) || exp <= 0) return null;
  if (Math.floor(appNow() / 1000) >= exp) return null;
  const credentialVersion =
    typeof maybe.credentialVersion === "string" && maybe.credentialVersion
      ? maybe.credentialVersion
      : undefined;

  return {
    userId,
    username,
    displayName,
    systemRole,
    exp,
    ...(credentialVersion ? { credentialVersion } : {}),
  };
}

/**
 * Changes whenever the account password changes, which revokes every token
 * signed for the previous credential without a server-side session table.
 */
export async function sessionCredentialVersion(
  userId: string,
  passwordHash: string | null,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    toBuffer(
      bytes(`insightflare:session:${userId}\u0000${passwordHash ?? ""}`),
    ),
  );
  return base64UrlEncode(new Uint8Array(digest).slice(0, 16));
}

export async function readSessionUser(
  env: Env,
  userId: string,
): Promise<SessionUserRecord | null> {
  const users = scan(schema.users);
  const matching = filter(users, eq(users.columns.id, param(userId)));
  const row = await createAccessDatabaseClient(env.DB).first(
    compileD1Query(
      limit(
        project(matching, {
          id: matching.columns.id,
          username: matching.columns.username,
          name: matching.columns.name,
          systemRole: matching.columns.system_role,
          passwordHash: matching.columns.password_hash,
        }),
        1,
      ),
      { tag: "auth.session.user" },
    ),
  );
  if (!row || typeof row.id !== "string") return null;
  return {
    id: row.id,
    username: row.username ?? null,
    name: row.name ?? null,
    systemRole: row.systemRole === "admin" ? "admin" : "user",
    passwordHash: row.passwordHash ?? null,
  };
}

/**
 * A signature only proves the token was issued once. The account must still
 * exist and hold the same credential; the role always comes from the database
 * so demotion takes effect on the next request.
 */
async function confirmSessionClaims(
  env: Env,
  claims: EdgeSessionClaims,
): Promise<EdgeSessionClaims | null> {
  if (!claims.credentialVersion) return null;
  const user = await readSessionUser(env, claims.userId);
  if (!user) return null;
  const expected = await sessionCredentialVersion(user.id, user.passwordHash);
  if (expected !== claims.credentialVersion) return null;
  return { ...claims, systemRole: user.systemRole };
}

export async function createSessionToken(
  env: Env,
  user: SessionUserRecord,
  maxAgeSeconds: number = SESSION_DURATION_SECONDS,
): Promise<string> {
  const username = user.username || user.id;
  const payload: EdgeSessionClaims = {
    userId: user.id,
    username,
    displayName: user.name || username,
    systemRole: user.systemRole,
    exp: Math.floor(appNow() / 1000) + maxAgeSeconds,
    credentialVersion: await sessionCredentialVersion(
      user.id,
      user.passwordHash,
    ),
  };
  const encodedPayload = base64UrlEncode(bytes(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await sessionHmacKey(env),
    toBuffer(bytes(encodedPayload)),
  );
  return `${encodedPayload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export function sessionCookieHeader(
  token: string,
  maxAgeSeconds: number = SESSION_DURATION_SECONDS,
): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

export async function requireSession(
  request: Request,
  env: Env,
): Promise<EdgeSessionClaims | null> {
  const token = extractSessionToken(request);
  if (!token) return null;
  return memoizeRequestRead(request, "auth:session", async () => {
    const claims = await verifySessionToken(token, env);
    return claims ? confirmSessionClaims(env, claims) : null;
  });
}

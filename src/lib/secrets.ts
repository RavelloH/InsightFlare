export const SECRET_PURPOSES = {
  accountActionTokenHash: "insightflare:account-action-token-hash:v1",
  dashboardSession: "insightflare:dashboard-session:v1",
  apiKeyHash: "insightflare:api-key-hash:v1",
  aiRequestFingerprint: "insightflare:ai-request-fingerprint:v1",
  aiCloudflareTokenEncryption: "insightflare:ai-cloudflare-token:v1",
  visitorDailySalt: "insightflare:visitor-daily-salt:v1",
  notificationSecretEncryption:
    "insightflare:notification-secret-encryption:v1",
  loginTurnstileSecretEncryption:
    "insightflare:login-turnstile-secret-encryption:v1",
  analyticsEngineSecretEncryption:
    "insightflare:analytics-engine-secret-encryption:v1",
  legacyBotAnalyticsSecretEncryption:
    "insightflare:bot-analytics-secret-encryption:v1",
  teamInviteTokenEncryption: "insightflare:team-invite-token-encryption:v1",
  chatProviderSecretEncryption:
    "insightflare:chat-provider-secret-encryption:v1",
  notificationImage: "insightflare:notification-image:v1",
} as const;

export interface SecretSource {
  MAIN_SECRET?: string;
  DAILY_SALT_SECRET?: string;
}

// Roots and purposes come from deployment configuration, not request input.
// Cache resolved values so hot requests avoid repeating HMAC key derivation.
const derivedSecretCache = new Map<string, string>();

function bytes(input: string): Uint8Array {
  const encoded = new TextEncoder().encode(input);
  const out = new Uint8Array(encoded.length);
  out.set(encoded);
  return out;
}

function toArrayBuffer(input: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(input.length);
  out.set(input);
  return out.buffer;
}

function hex(input: Uint8Array): string {
  return Array.from(input)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function normalizedSecret(value: unknown): string {
  return String(value || "").trim();
}

export function rootSecret(source: SecretSource): string | null {
  return (
    normalizedSecret(source.MAIN_SECRET) ||
    normalizedSecret(source.DAILY_SALT_SECRET) ||
    null
  );
}

export async function deriveSecret(
  root: string,
  purpose: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(bytes(root)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(bytes(purpose)),
  );
  return hex(new Uint8Array(signature));
}

async function cachedDerivedSecret(
  root: string,
  purpose: string,
): Promise<string> {
  const cacheKey = `${root.length}:${root}${purpose}`;
  const cached = derivedSecretCache.get(cacheKey);
  if (cached) return cached;

  const derived = await deriveSecret(root, purpose);
  derivedSecretCache.set(cacheKey, derived);
  return derived;
}

export async function dashboardSessionSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root
    ? cachedDerivedSecret(root, SECRET_PURPOSES.dashboardSession)
    : null;
}

export async function apiKeyHashSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root ? cachedDerivedSecret(root, SECRET_PURPOSES.apiKeyHash) : null;
}

export async function aiRequestFingerprintSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root
    ? cachedDerivedSecret(root, SECRET_PURPOSES.aiRequestFingerprint)
    : null;
}

export async function accountActionTokenHashSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root
    ? cachedDerivedSecret(root, SECRET_PURPOSES.accountActionTokenHash)
    : null;
}

export async function notificationImageSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root
    ? cachedDerivedSecret(root, SECRET_PURPOSES.notificationImage)
    : null;
}

export async function visitorDailySaltSecret(
  source: SecretSource,
): Promise<string | null> {
  const root = rootSecret(source);
  return root
    ? cachedDerivedSecret(root, SECRET_PURPOSES.visitorDailySalt)
    : null;
}

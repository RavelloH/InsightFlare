export async function derivePerformanceInstanceId(
  secret: string,
): Promise<string> {
  if (!secret.trim()) throw new Error("performance_report_missing_secret");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode("insightflare:performance-report:instance-id:v1"),
    ),
  ).slice(0, 16);
  digest[6] = (digest[6]! & 15) | 128;
  digest[8] = (digest[8]! & 63) | 128;
  const hex = Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function safeBuildVersion(value: unknown): string {
  return typeof value === "string" &&
    /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly)(?:[.-]\d{1,8})?)?(?:\+[0-9a-f]{7,12})?$/.test(
      value,
    )
    ? value
    : "unknown";
}

export function performanceBuildIdentity() {
  const sha: unknown = import.meta.env.VITE_COMMIT_SHA;
  return {
    version: safeBuildVersion(import.meta.env.VITE_APP_VERSION),
    gitSha: typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : null,
  };
}

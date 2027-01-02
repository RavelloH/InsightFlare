import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { parseIpAddress } from "@/lib/blocking/parser";

type IpAddress = NonNullable<ReturnType<typeof parseIpAddress>>;
type IpPrefix = { bits: IpAddress["bits"]; network: bigint; shift: bigint };

interface NetworkFeed {
  url: string;
  scope: "client" | "provider";
}

// Stable persisted keys. A reported IP is evidence supplied by the API caller.
export const AI_REQUEST_VERIFICATION = {
  declared: 1,
  reportedIpMatch: 2,
  reportedIpMismatch: 3,
  unavailable: 4,
  reportedProviderIpMatch: 5,
  cloudflare: 6,
} as const;
export type AiRequestVerification =
  (typeof AI_REQUEST_VERIFICATION)[keyof typeof AI_REQUEST_VERIFICATION];

const FRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;
const FETCH_TIMEOUT_MS = 1_500;
const MAX_FEED_BYTES = 128 * 1024;
const MAX_PREFIXES = 2_048;

export function parseReportedAiIp(value: unknown): IpAddress | null {
  if (typeof value !== "string" || value.length > 45) return null;
  // Decimal IPv4 octets with leading zeroes are ambiguous across parsers.
  const tail = value.slice(value.lastIndexOf(":") + 1);
  if (tail.includes(".") && /(?:^|\.)0\d/u.test(tail)) return null;
  const ip = parseIpAddress(value);
  if (ip?.bits === 128 && ip.value >> 32n === 0xffffn) {
    return { bits: 32, value: ip.value & 0xffff_ffffn };
  }
  return ip;
}

function compilePrefix(
  value: unknown,
  bits: IpAddress["bits"],
): IpPrefix | null {
  if (typeof value !== "string" || !/^[0-9a-f.:]+\/[1-9]\d{0,2}$/iu.test(value))
    return null;
  const separator = value.indexOf("/");
  const ip = parseReportedAiIp(value.slice(0, separator));
  const length = Number(value.slice(separator + 1));
  if (ip?.bits !== bits || length > bits) return null;
  const shift = BigInt(bits - length);
  const network = ip.value >> shift;
  if (network << shift !== ip.value) return null;
  return { bits, network, shift };
}

function compileFeed(body: unknown): IpPrefix[] | null {
  if (body === null || typeof body !== "object" || !("prefixes" in body))
    return null;
  const { prefixes } = body;
  if (
    !Array.isArray(prefixes) ||
    prefixes.length === 0 ||
    prefixes.length > MAX_PREFIXES
  )
    return null;
  const ranges: IpPrefix[] = [];
  for (const entry of prefixes as unknown[]) {
    if (entry === null || typeof entry !== "object") return null;
    const range =
      "ipv4Prefix" in entry && !("ipv6Prefix" in entry)
        ? compilePrefix(entry.ipv4Prefix, 32)
        : "ipv6Prefix" in entry && !("ipv4Prefix" in entry)
          ? compilePrefix(entry.ipv6Prefix, 128)
          : null;
    if (!range) return null;
    ranges.push(range);
  }
  return ranges;
}

async function fetchPrefixes(
  url: string,
  fetcher: typeof fetch,
): Promise<IpPrefix[] | null> {
  try {
    const response = await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body = await readBoundedBody(response, MAX_FEED_BYTES);
    if (!body.ok) {
      if (!response.bodyUsed) await response.body?.cancel();
      return null;
    }
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body.bytes),
    );
    return compileFeed(json);
  } catch {
    return null;
  }
}

export function createAiIpVerifier({
  fetcher = (...args) => fetch(...args),
  now = Date.now,
}: {
  fetcher?: typeof fetch;
  now?: () => number;
} = {}) {
  const cache = new Map<
    string,
    { expiresAt: number; ranges: IpPrefix[] | null }
  >();
  const pending = new Map<string, Promise<IpPrefix[] | null>>();

  function prefixes(
    url: string,
  ): IpPrefix[] | null | Promise<IpPrefix[] | null> {
    const cached = cache.get(url);
    if (cached && cached.expiresAt > now()) return cached.ranges;
    const existing = pending.get(url);
    if (existing) return existing;
    const refresh = fetchPrefixes(url, fetcher).then((ranges) => {
      cache.set(url, {
        expiresAt: now() + (ranges ? FRESH_MS : RETRY_MS),
        ranges,
      });
      pending.delete(url);
      return ranges;
    });
    pending.set(url, refresh);
    return refresh;
  }

  return async (
    feed: NetworkFeed | null,
    ip: IpAddress | null,
  ): Promise<AiRequestVerification> => {
    if (!ip) return AI_REQUEST_VERIFICATION.declared;
    if (!feed) return AI_REQUEST_VERIFICATION.unavailable;
    const ranges = await prefixes(feed.url);
    if (!ranges) return AI_REQUEST_VERIFICATION.unavailable;
    const matches = ranges.some(
      ({ bits, shift, network }) =>
        ip.bits === bits && ip.value >> shift === network,
    );
    if (!matches) return AI_REQUEST_VERIFICATION.reportedIpMismatch;
    return feed.scope === "provider"
      ? AI_REQUEST_VERIFICATION.reportedProviderIpMatch
      : AI_REQUEST_VERIFICATION.reportedIpMatch;
  };
}

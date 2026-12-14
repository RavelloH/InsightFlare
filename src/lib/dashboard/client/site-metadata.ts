import type { SiteIconResolver } from "@insightflare/product-ui/site-icon";

import { fetchPrivateJson } from "@/lib/dashboard/client/request";

export const radarMetadataFields = [
  "icon",
  "title",
  "description",
  "siteName",
  "canonicalUrl",
  "finalUrl",
  "language",
  "author",
  "keywords",
  "h1",
  "publishedTime",
  "modifiedTime",
] as const;

type Field = (typeof radarMetadataFields)[number] | "image" | "themeColor";
type Metadata = Partial<Record<Field, string | null>>;
type CacheEntry = Partial<
  Record<Field, { value: string | null; expires: number }>
>;
const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<void>>();
const MAX_ENTRIES = 512;
const CACHE_TTL = 60 * 60 * 1000;
const FAILURE_TTL = 60 * 1000;
const isDemo = import.meta.env.VITE_DEMO_MODE === "1";

function normalizeUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  return url.href;
}

function cached(url: string): Metadata {
  const entry = cache.get(url);
  if (!entry) return {};
  const data: Metadata = {};
  for (const [field, item] of Object.entries(entry)) {
    if (item && item.expires > Date.now()) data[field as Field] = item.value;
    else entry[field as Field] = undefined;
  }
  if (!Object.keys(data).length) cache.delete(url);
  return data;
}

export async function fetchPrivateSiteMetadata(
  value: string,
  fields: readonly Field[],
): Promise<Metadata> {
  const url = normalizeUrl(value);
  if (isDemo) return {};
  const requested = [...new Set(fields)].sort();
  for (;;) {
    const prior = cached(url);
    const missing = requested.filter((field) => !(field in prior));
    if (!missing.length) return prior;
    // Different consumers may request overlapping subsets. Serialize only
    // within a URL, then request whichever fields are still missing.
    const existing = pending.get(url);
    if (existing) {
      await existing;
      continue;
    }
    const request = (async () => {
      let data: Metadata = {};
      let ttl = FAILURE_TTL;
      try {
        const result = await fetchPrivateJson<{ ok: boolean; data: Metadata }>(
          "/api/private/resources/site-meta",
          { url, fields: missing.join(",") },
          { cache: "no-store" },
        );
        if (result.ok && result.data) {
          data = result.data;
          ttl = CACHE_TTL;
        }
      } catch {
        // A transient API failure must not suppress a successful cached field.
      }
      const entry = cache.get(url) ?? {};
      const now = Date.now();
      for (const field of missing) {
        const value = data[field];
        entry[field] = {
          value: typeof value === "string" ? value : null,
          expires: now + ttl,
        };
      }
      if (cache.size >= MAX_ENTRIES && !cache.has(url))
        cache.delete(cache.keys().next().value!);
      cache.set(url, entry);
    })();
    pending.set(url, request);
    try {
      await request;
      return cached(url);
    } finally {
      if (pending.get(url) === request) pending.delete(url);
    }
  }
}

export const privateSiteIconResolver: SiteIconResolver | null = isDemo
  ? null
  : {
      cachedIcon(origin) {
        return cached(normalizeUrl(origin)).icon;
      },
      async discoverIcon(origin) {
        const result = await fetchPrivateSiteMetadata(origin, ["icon"]);
        return result.icon ?? null;
      },
    };

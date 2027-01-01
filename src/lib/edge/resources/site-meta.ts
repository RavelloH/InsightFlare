import {
  currentHotspotCollector,
  type SiteMetaOutcome,
} from "@/lib/edge/analytics-engine/hotspot-collector";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import { jsonResponse } from "@/lib/response";

const fields = [
  "icon",
  "title",
  "siteName",
  "description",
  "image",
  "canonicalUrl",
  "finalUrl",
  "language",
  "themeColor",
  "author",
  "keywords",
  "h1",
  "publishedTime",
  "modifiedTime",
] as const;
type Field = (typeof fields)[number];
type Metadata = Record<Field, string | null>;
type Dependencies = {
  fetch: typeof fetch;
  cache?: Pick<Cache, "match" | "put">;
  rewrite: (html: string, url: string) => Promise<Metadata>;
  allowedRuntime: boolean;
};
const MAX_BYTES = 128 * 1024;
/** Some sites refuse requests that do not say who is asking. */
export const SITE_META_USER_AGENT =
  "Mozilla/5.0 (compatible; InsightFlare; +https://insightflare.net)";

type FailureOutcome = Exclude<SiteMetaOutcome, "fetched">;

/** The other site gave no usable page. The message is its safe category. */
class UpstreamFailure extends Error {
  constructor(readonly outcome: FailureOutcome) {
    super(outcome);
  }
}

/** Null when the response is an HTML page that can be read. */
function refusalOutcome(response: Response): FailureOutcome | null {
  const { status } = response;
  if (response.redirected) return "badRedirect";
  if (status === 404 || status === 410) return "notFound";
  if (status === 429) return "rateLimited";
  if (status === 401 || status === 403 || status === 451) return "blocked";
  if (status >= 500) return "serverError";
  if (!response.ok) return "badStatus";
  return /^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(
    response.headers.get("content-type") || "",
  )
    ? null
    : "notHtml";
}
const empty = (): Metadata =>
  Object.fromEntries(fields.map((field) => [field, null])) as Metadata;

// Use the same runtime egress boundary as CIMD. DNS preflight cannot pin
// the subsequent connection and must not substitute for this flag.
export function publicEgressEnforced(): boolean {
  return (
    (
      globalThis as typeof globalThis & {
        Cloudflare?: {
          compatibilityFlags?: { global_fetch_strictly_public?: boolean };
        };
      }
    ).Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true
  );
}
export function siteMetadataRuntimeEnabled(): boolean {
  return publicEgressEnforced() && typeof HTMLRewriter !== "undefined";
}
export function normalizeTarget(input: string): URL {
  if (input.length > 2048 || /[\\\s]/.test(input))
    throw new Error("Invalid URL");
  const url = new URL(input);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !host.includes(".") ||
    host.length > 253 ||
    host.includes(":") ||
    /^\d+(?:\.\d+)*$/.test(host) ||
    !host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /(?:^|\.)(?:localhost|local|internal|localhost\.localdomain|test|example|invalid|home|lan|onion|alt|arpa)$/i.test(
      host,
    )
  ) {
    throw new Error("Invalid URL");
  }
  url.hostname = host;
  url.hash = "";
  return url;
}

// HTMLRewriter exposes raw entity references in text and attributes.
const commonEntities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decodeMetadataEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi,
    (original, entity: string) => {
      if (!entity.startsWith("#"))
        return Object.hasOwn(commonEntities, entity.toLowerCase())
          ? commonEntities[entity.toLowerCase()]
          : original;
      const hex = entity[1]?.toLowerCase() === "x";
      const codePoint = Number.parseInt(
        entity.slice(hex ? 2 : 1),
        hex ? 16 : 10,
      );
      return codePoint > 0 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : "\ufffd";
    },
  );
}

function resolveUrl(value: string | null, base: string): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(decodeMetadataEntities(value), base);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      url.href.length <= 2048
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export async function rewriteMetadata(
  html: string,
  finalUrl: string,
): Promise<Metadata> {
  const result = empty();
  const meta: Record<string, string> = Object.create(null);
  let base = finalUrl;
  let baseSeen = false;
  const icons: string[] = [];
  const touchIcons: string[] = [];
  let canonical: string | null = null;
  let title = "";
  let h1 = "";
  let titleSeen = false;
  let h1Seen = false;
  const textHandler = (field: "title" | "h1") => {
    let capturing = false;
    return {
      element(el: Element) {
        capturing = field === "title" ? !titleSeen : !h1Seen;
        if (field === "title") titleSeen = true;
        else h1Seen = true;
        el.onEndTag(() => {
          capturing = false;
        });
      },
      text(chunk: { text: string }) {
        if (!capturing) return;
        if (field === "title" && title.length < 2048)
          title += chunk.text.slice(0, 2048 - title.length);
        if (field === "h1" && h1.length < 2048)
          h1 += chunk.text.slice(0, 2048 - h1.length);
      },
    };
  };
  const rewriter = new HTMLRewriter()
    .on("html", {
      element(el) {
        result.language ??= el.getAttribute("lang")?.slice(0, 128) || null;
      },
    })
    .on("base[href]", {
      element(el) {
        if (!baseSeen) {
          baseSeen = true;
          base = resolveUrl(el.getAttribute("href"), finalUrl) || finalUrl;
        }
      },
    })
    .on("meta[content]", {
      element(el) {
        const key = (
          el.getAttribute("property") ||
          el.getAttribute("name") ||
          ""
        ).toLowerCase();
        const value = el.getAttribute("content")?.trim().slice(0, 2048);
        if (key && value && !meta[key]) meta[key] = value;
      },
    })
    .on("link[rel][href]", {
      element(el) {
        const rel = (el.getAttribute("rel") || "").toLowerCase().split(/\s+/);
        const href = el.getAttribute("href");
        if (href && href.length <= 2048) {
          if (rel.includes("icon") && icons.length < 16) icons.push(href);
          if (
            rel.some(
              (token) =>
                token === "apple-touch-icon" ||
                token === "apple-touch-icon-precomposed",
            ) &&
            touchIcons.length < 16
          )
            touchIcons.push(href);
        }
        if (!canonical && rel.includes("canonical")) canonical = href;
      },
    })
    .on("title", textHandler("title"))
    .on("h1", textHandler("h1"));
  await rewriter
    .transform(new Response(html, { headers: { "content-type": "text/html" } }))
    .arrayBuffer();
  const clean = (value?: string | null) =>
    value
      ? decodeMetadataEntities(value)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 1024) || null
      : null;
  result.title = clean(meta["og:title"] || meta["twitter:title"] || title);
  result.siteName = clean(meta["og:site_name"]);
  result.description = clean(
    meta["og:description"] || meta["twitter:description"] || meta.description,
  );
  result.image = resolveUrl(meta["og:image"] || meta["twitter:image"], base);
  result.icon =
    [...icons, ...touchIcons]
      .map((value) => resolveUrl(value, base))
      .find((value) => {
        if (!value) return false;
        try {
          normalizeTarget(value);
          return true;
        } catch {
          return false;
        }
      }) ?? null;
  result.canonicalUrl = resolveUrl(canonical || meta["og:url"], base);
  result.finalUrl = finalUrl;
  result.themeColor = clean(meta["theme-color"]);
  result.author = clean(meta.author || meta["article:author"]);
  result.keywords = clean(meta.keywords);
  result.h1 = clean(h1);
  result.publishedTime = clean(meta["article:published_time"]);
  result.modifiedTime = clean(meta["article:modified_time"]);
  return result;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) throw new UpstreamFailure("emptyBody");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const prefix = value.slice(0, MAX_BYTES - size);
      size += prefix.byteLength;
      chunks.push(prefix);
      if (size >= MAX_BYTES) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

export async function handleSiteMetaRequest(
  request: Request,
  overrides: Partial<Dependencies> = {},
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  let target: URL;
  try {
    target = normalizeTarget(query.get("url") || "");
  } catch {
    return jsonResponse({ error: "Invalid URL" }, 400);
  }
  const requested = [
    ...new Set((query.get("fields") || "").split(",").map((s) => s.trim())),
  ];
  if (
    !requested.length ||
    requested.some((field) => !fields.includes(field as Field))
  )
    return jsonResponse({ error: "Invalid fields" }, 400);
  const deps: Dependencies = {
    // Preserve the Worker global receiver; calling an unbound fetch as deps.fetch throws.
    fetch: (input, init) => globalThis.fetch(input, init),
    cache:
      typeof caches !== "undefined"
        ? (caches as CacheStorage & { default?: Cache }).default
        : undefined,
    rewrite: rewriteMetadata,
    allowedRuntime: siteMetadataRuntimeEnabled(),
    ...overrides,
  };
  if (import.meta.env.VITE_DEMO_MODE === "1")
    return jsonResponse(
      {
        ok: true,
        data: Object.fromEntries(requested.map((field) => [field, null])),
      },
      200,
      { "cache-control": "private, no-store" },
    );
  if (!deps.allowedRuntime)
    return jsonResponse({ error: "Site metadata unavailable" }, 503);
  const requestUrl = new URL(request.url);
  if (target.hostname === requestUrl.hostname)
    return jsonResponse({ error: "Invalid URL" }, 400);
  const cacheUrl = new URL("/__insightflare_internal/site-meta/v4", requestUrl);
  cacheUrl.searchParams.set("url", target.href);
  const key = new Request(cacheUrl);
  const project = (data: Metadata) =>
    Object.fromEntries(requested.map((field) => [field, data[field as Field]]));
  // A site without a readable page has no metadata; that is an answer, not a
  // failure of this endpoint. The reason is only recorded for operators.
  const respond = (
    outcome: SiteMetaOutcome,
    data: Metadata,
    fromCache: boolean,
  ) => {
    currentHotspotCollector(currentInvocationLogger())?.recordSiteMeta(
      outcome,
      fromCache,
    );
    return jsonResponse({ ok: true, data: project(data) }, 200, {
      "cache-control": "private, no-store",
    });
  };
  try {
    const cached = await deps.cache?.match(key);
    if (cached) {
      const entry = (await cached.json()) as {
        data?: Metadata;
        outcome?: SiteMetaOutcome;
      };
      if (entry.data) return respond("fetched", entry.data, true);
      if (entry.outcome) return respond(entry.outcome, empty(), true);
    }
  } catch {
    /* Cache is optional. */
  }
  const store = async (
    entry: { data: Metadata } | { outcome: SiteMetaOutcome },
    maxAge: number,
  ) => {
    try {
      await deps.cache?.put(
        key,
        jsonResponse(entry, 200, {
          "cache-control": `public, max-age=${maxAge}`,
        }),
      );
    } catch {
      /* Best effort. */
    }
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const operation = async () => {
      let current = target;
      for (let hop = 0; hop <= 3; hop++) {
        if (current.hostname === requestUrl.hostname)
          throw new UpstreamFailure("badRedirect");
        const response = await deps
          .fetch(current.href, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
            credentials: "omit",
            cache: "no-store",
            headers: {
              accept: "text/html,application/xhtml+xml",
              "user-agent": SITE_META_USER_AGENT,
            },
          })
          .catch(() => {
            throw new UpstreamFailure("unreachable");
          });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location || hop === 3) throw new UpstreamFailure("badRedirect");
          try {
            current = normalizeTarget(new URL(location, current).href);
          } catch {
            throw new UpstreamFailure("badRedirect");
          }
          continue;
        }
        const refusal = refusalOutcome(response);
        if (refusal) {
          await response.body?.cancel().catch(() => {});
          throw new UpstreamFailure(refusal);
        }
        const html = await readLimited(response).catch((error: unknown) => {
          throw error instanceof UpstreamFailure
            ? error
            : new UpstreamFailure("unreachable");
        });
        return deps.rewrite(html, current.href);
      }
      throw new UpstreamFailure("badRedirect");
    };
    const data = await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new UpstreamFailure("timeout"));
          controller.abort();
        }, 5000);
      }),
    ]);
    await store({ data }, 604800);
    return respond("fetched", data, false);
  } catch (error) {
    if (!(error instanceof UpstreamFailure))
      return jsonResponse({ error: "Unable to read metadata" }, 502);
    await store({ outcome: error.outcome }, 3600);
    return respond(error.outcome, empty(), false);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

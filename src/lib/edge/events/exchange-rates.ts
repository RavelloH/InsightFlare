import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import type { Env } from "@/lib/edge/types";
import { normalizeServiceBaseUrl } from "@/lib/external-services";
import type { RateHistory } from "@/lib/revenue/conversion";

/**
 * Daily rates from InsightFlare Rates (https://github.com/InsightFlare/rates),
 * one public file per currency. A request reveals the currency and nothing
 * about the site or its orders. The rates are cached in memory and in the
 * Worker edge cache.
 */
const DEFAULT_BASE_URL = "https://rates.insightflare.net";
const TIMEOUT_MS = 4000;
const MAX_BYTES = 512 * 1024;
const TTL_MS = 60 * 60 * 1000;
const TTL_SECONDS = TTL_MS / 1000;
/** New files per request. They are kept, so the next request gets further. */
const MAX_NEW_FILES = 40;

export class ExchangeRatesUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("exchange_rates_unavailable", options);
  }
}

/** At most one entry per supported currency. */
const cache = new Map<string, { readAt: number; history: RateHistory }>();
const inFlight = new Map<string, Promise<RateHistory>>();

export function clearExchangeRates(): void {
  cache.clear();
  inFlight.clear();
}

function getEdgeCache(): Cache | undefined {
  return typeof caches !== "undefined"
    ? (caches as CacheStorage & { default?: Cache }).default
    : undefined;
}

function parseHistory(value: unknown, currency: string): RateHistory {
  const file = value as Record<string, unknown> | null;
  const rates = file?.rates;
  if (
    file?.schema !== 1 ||
    file.base !== "USD" ||
    file.currency !== currency ||
    typeof rates !== "object" ||
    rates === null ||
    !Object.entries(rates).every(
      ([date, rate]) =>
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        typeof rate === "number" &&
        Number.isFinite(rate) &&
        rate > 0,
    )
  )
    throw new Error("rates_invalid");
  return rates as RateHistory;
}

async function decodeHistoryResponse(
  response: Response,
  currency: string,
): Promise<{ history: RateHistory; text: string }> {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`rates_status_${response.status}`);
  }
  const body = await readBoundedBody(response, MAX_BYTES);
  if (!body.ok) throw new Error(`rates_${body.reason}`);
  const text = new TextDecoder().decode(body.bytes);
  const history = parseHistory(JSON.parse(text), currency);
  return { history, text };
}

async function loadHistory(
  url: string,
  currency: string,
  known: { readAt: number; history: RateHistory } | undefined,
): Promise<RateHistory> {
  const edgeCache = getEdgeCache();
  const cacheKey = edgeCache ? new Request(url, { method: "GET" }) : undefined;
  if (edgeCache && cacheKey) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        const { history } = await decodeHistoryResponse(cached, currency);
        cache.set(url, { readAt: Date.now(), history });
        return history;
      }
    } catch {
      /* Cache API is optional; ignore errors and corrupt entries. */
    }
  }
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const { history, text } = await decodeHistoryResponse(response, currency);
    cache.set(url, { readAt: Date.now(), history });
    if (edgeCache && cacheKey) {
      try {
        await edgeCache.put(
          cacheKey,
          new Response(text, {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${TTL_SECONDS}`,
            },
          }),
        );
      } catch {
        /* Cache API write is best effort. */
      }
    }
    return history;
  } catch (error) {
    // Rates of past days hardly ever change.
    if (known) return known.history;
    throw error;
  }
}

async function readHistory(
  url: string,
  currency: string,
): Promise<RateHistory> {
  const known = cache.get(url);
  if (known && Date.now() - known.readAt < TTL_MS) return known.history;
  const active = inFlight.get(url);
  if (active) return active;
  const loader = loadHistory(url, currency, known).finally(() => {
    if (inFlight.get(url) === loader) inFlight.delete(url);
  });
  inFlight.set(url, loader);
  return loader;
}

/** All of them or none: a total must not lack a currency without a word. */
export async function readRateHistories(
  env: Pick<Env, "EXCHANGE_RATE_API_BASE_URL">,
  currencies: readonly string[],
): Promise<ReadonlyMap<string, RateHistory>> {
  const baseUrl = normalizeServiceBaseUrl(
    env.EXCHANGE_RATE_API_BASE_URL,
    DEFAULT_BASE_URL,
  );
  const files = [...new Set(currencies.filter(isRevenueCurrency))].map(
    (code) => ({
      code,
      url: `${baseUrl}/v1/revenue/history/${code}.json`,
    }),
  );
  const skipped = new Set(
    files.filter(({ url }) => !cache.has(url)).slice(MAX_NEW_FILES),
  );
  const results = await Promise.allSettled(
    files
      .filter((file) => !skipped.has(file))
      .map(
        async ({ code, url }) => [code, await readHistory(url, code)] as const,
      ),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed || skipped.size)
    throw new ExchangeRatesUnavailableError({ cause: failed?.reason });
  return new Map(
    results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    ),
  );
}

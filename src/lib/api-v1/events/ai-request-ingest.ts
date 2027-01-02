import { parseStrictJsonObject } from "@insightflare/sdk-core/strict-json";

import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { jsonError, jsonSuccess } from "@/lib/api-v1/contract/wire-helpers";
import { createDatabaseRuntime } from "@/lib/db";
import { aiRequestBufferName } from "@/lib/edge/ai-requests/lifecycle";
import { aiRequestSitePolicy } from "@/lib/edge/ai-requests/policy";
import {
  AI_REQUEST_LIMITS,
  AI_REQUEST_SCOPE,
  type AiRequestCandidate,
  type AiRequestResult,
  normalizeAiRequest,
  occurredAtIsAllowed,
  skippedAiRequest,
} from "@/lib/edge/ai-requests/protocol";
import {
  type ApiKeyPrincipal,
  canAccessSiteId,
  hasApiScope,
} from "@/lib/edge/auth/api-key-auth";
import { repeatRefusedReads } from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";
import { aiRequestFingerprintSecret } from "@/lib/secrets";
const encoder = new TextEncoder();

function retry(request: Request, status = 503, after = "30"): Response {
  const response = jsonError(
    status === 429 ? "resource_exhausted" : "temporarily_unavailable",
    "AI requests could not be confirmed. Retry with the same request IDs.",
    status,
    undefined,
    request,
  );
  response.headers.set("retry-after", after);
  return response;
}

function success(request: Request, results: AiRequestResult[]): Response {
  const counts = { accepted: 0, duplicate: 0, ignored: 0, rejected: 0 };
  for (const result of results) counts[result.status]++;
  return jsonSuccess(
    {
      durability: counts.accepted || counts.duplicate ? "accepted" : "none",
      ...counts,
      results,
    },
    { request, status: counts.accepted ? 202 : 200 },
  );
}

export async function handleAiRequestIngest({
  request,
  env,
  principal,
  now = Date.now(),
}: {
  request: Request;
  env: Env;
  principal: ApiKeyPrincipal;
  now?: number;
}): Promise<Response> {
  const error = (
    code: string,
    message: string,
    status: number,
    details?: Record<string, unknown>,
  ) => jsonError(code, message, status, details, request);
  if (!hasApiScope(principal, AI_REQUEST_SCOPE))
    return error(
      "missing_scope",
      "The API key does not have the required scope.",
      403,
      { requiredScope: AI_REQUEST_SCOPE },
    );

  const bounded = await readBoundedBody(request, AI_REQUEST_LIMITS.bodyBytes);
  if (!bounded.ok && bounded.reason === "too_large")
    return error(
      "payload_too_large",
      "AI request body exceeds the maximum size",
      413,
      { maxBytes: AI_REQUEST_LIMITS.bodyBytes },
    );
  const contentType = request.headers.get("content-type") ?? "";
  const encoding = request.headers.get("content-encoding");
  if (
    !/^application\/json(?:\s*;|$)/iu.test(contentType) ||
    (encoding && encoding.trim().toLowerCase() !== "identity")
  )
    return error(
      "unsupported_media_type",
      "AI requests require an uncompressed application/json body",
      415,
    );
  if (!bounded.ok)
    return error("validation_failed", "A JSON object is required", 400);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes);
  } catch {
    return error(
      "validation_failed",
      "The request body is not valid UTF-8",
      400,
    );
  }
  const parsed = parseStrictJsonObject(text, {
    maxBytes: AI_REQUEST_LIMITS.bodyBytes,
    maxNodes: AI_REQUEST_LIMITS.items * 20 + 5,
    maxDepth: 4,
  });
  if (!parsed.ok)
    return error(
      "validation_failed",
      "The request body is not a supported JSON object",
      400,
    );
  const body = parsed.value;
  if (body.version !== undefined && body.version !== 1)
    return error(
      "validation_failed",
      "Unsupported AI request protocol version",
      400,
    );
  if (!Array.isArray(body.requests) || !body.requests.length)
    return error(
      "validation_failed",
      "requests must be a non-empty array",
      400,
    );
  if (body.requests.length > AI_REQUEST_LIMITS.items)
    return error(
      "payload_too_large",
      "Too many AI requests in one batch",
      413,
      { maxItems: AI_REQUEST_LIMITS.items },
    );
  const siteId = typeof body.siteId === "string" ? body.siteId : "";
  const notFound = () => error("resource_not_found", "Site not found", 404);
  if (!siteId || siteId.length > 120 || !canAccessSiteId(principal, siteId))
    return notFound();

  try {
    const db = repeatRefusedReads(createDatabaseRuntime(env.DB));
    const findSite = () =>
      db.first<{
        domain: string;
        site_pk: number | null;
        generation: number;
        reset_at_ms: number;
      }>({
        sql:
          "SELECT s.domain, a.site_pk, COALESCE(a.generation, 1) AS generation, " +
          "COALESCE(a.reset_at_ms, 0) AS reset_at_ms FROM sites s " +
          "LEFT JOIN ai_request_server_sites a ON a.site_id = s.id " +
          "WHERE s.id = ? AND s.team_id = ? AND COALESCE(a.closed, 0) = 0",
        bindings: [siteId, principal.teamId],
        tag: "ai_requests.server.site",
      });
    const resetKeyError = (resetAt: number): Response | null => {
      const minimumKeyCreatedAt = Math.floor(resetAt / 1_000) + 1;
      return resetAt && (principal.createdAt ?? 0) < minimumKeyCreatedAt
        ? error(
            "missing_scope",
            "Use an API key issued after this site's AI data reset.",
            403,
            { minimumKeyCreatedAt },
          )
        : null;
    };
    let site = await findSite();
    if (!site) return notFound();
    const oldKey = resetKeyError(site.reset_at_ms);
    if (oldKey) return oldKey;
    const namespace = env.AI_REQUESTS_DO;
    const secret = await aiRequestFingerprintSecret(env);
    if (!namespace || !secret) return retry(request);

    const policy = await aiRequestSitePolicy(env, siteId, site.domain);
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const results: AiRequestResult[] = [];
    const candidates: AiRequestCandidate[] = [];
    // Keep in-flight WebCrypto jobs bounded on the edge.
    for (let index = 0; index < body.requests.length; index += 32) {
      const items = await Promise.all(
        body.requests
          .slice(index, index + 32)
          .map((item, offset) =>
            normalizeAiRequest(item, index + offset, policy, key),
          ),
      );
      for (const item of items) {
        if ("result" in item) results.push(item.result);
        else candidates.push(item.candidate);
      }
    }
    if (!candidates.length) return success(request, results);
    if (site.site_pk === null) {
      const resetAt = site.reset_at_ms;
      if (
        !candidates.some(
          (candidate) =>
            candidate.request !== null &&
            occurredAtIsAllowed(candidate.occurredAt, now, resetAt),
        )
      ) {
        results.push(
          ...candidates.map((candidate) =>
            skippedAiRequest(candidate, now, resetAt),
          ),
        );
        return success(
          request,
          results.sort((left, right) => left.index - right.index),
        );
      }
      const writes = await db.batch([
        {
          sql: "INSERT OR IGNORE INTO site_identities (site_id) SELECT id FROM sites WHERE id = ? AND team_id = ?",
          bindings: [siteId, principal.teamId],
          tag: "ai_requests.server.site_identity",
        },
        {
          sql:
            "INSERT OR IGNORE INTO ai_request_server_sites (site_pk, site_id) " +
            "SELECT i.site_pk, s.id FROM sites s JOIN site_identities i ON i.site_id = s.id WHERE s.id = ? AND s.team_id = ?",
          bindings: [siteId, principal.teamId],
          tag: "ai_requests.server.register_site",
        },
      ]);
      if (writes.some(({ success }) => !success)) return retry(request);
      site = await findSite();
      if (!site) return notFound();
      const retiredKey = resetKeyError(site.reset_at_ms);
      if (retiredKey) return retiredKey;
      if (site.site_pk === null) return retry(request);
    }

    const stub = namespace.get(
      namespace.idFromName(aiRequestBufferName(site.site_pk, site.generation)),
    );
    const response = await stub.fetch("https://ai-requests.internal/append", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sitePk: site.site_pk,
        generation: site.generation,
        resetAt: site.reset_at_ms,
        receivedAt: now,
        candidates,
      }),
    });
    if (response.status === 404) return notFound();
    if (response.status === 429)
      return retry(request, 429, response.headers.get("retry-after") ?? "30");
    if (!response.ok) return retry(request);
    const stored = await response.json<AiRequestResult[]>();
    if (
      !Array.isArray(stored) ||
      stored.length !== candidates.length ||
      !stored.every(
        ({ index, requestId, status }, offset) =>
          index === candidates[offset]?.index &&
          requestId === candidates[offset]?.requestId &&
          (status === "accepted" ||
            status === "duplicate" ||
            status === "ignored" ||
            status === "rejected"),
      )
    )
      return retry(request);
    results.push(...stored);
    return success(
      request,
      results.sort((left, right) => left.index - right.index),
    );
  } catch {
    return retry(request);
  }
}

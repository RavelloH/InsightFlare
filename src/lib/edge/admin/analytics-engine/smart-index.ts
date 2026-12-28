import { z } from "zod";

import { createDatabaseRuntime } from "@/lib/db";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  bad,
  conflict,
  forb,
  jsonResponseFor,
  na,
} from "@/lib/edge/admin/response";
import {
  changeSmartIndexPolicy,
  PAYLOAD_INDEX_POLICIES,
  readSmartIndexDiagnostics,
  sampleSmartIndexCandidate,
} from "@/lib/edge/events/smart-index-diagnostics";
import type { Env } from "@/lib/edge/types";

const candidateVersion = z
  .object({
    id: z.number().int().positive(),
    revision: z.number().int().nonnegative(),
    firstObservedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();
const policyUpdate = candidateVersion
  .extend({ policy: z.enum(PAYLOAD_INDEX_POLICIES) })
  .strict();

export async function handleSmartIndexAdmin(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const actor = await requireActor(env, request);
  if (actor instanceof Response) return actor;
  if (!actor.isAdmin)
    return forb(
      "Only system admins can manage Smart Index settings",
      "smart_index_forbidden",
      request,
    );

  const db = createDatabaseRuntime(env.DB);
  const now = Date.now();
  const reply = (data: object) =>
    jsonResponseFor(request, { ok: true, data }, 200, {
      "Cache-Control": "private, no-store",
    });

  if (request.method === "GET") {
    const cursor = url.searchParams.get("afterId") ?? "0";
    if (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
      return bad(
        "Invalid Smart Index cursor",
        "smart_index_invalid_cursor",
        request,
      );
    return reply(
      await readSmartIndexDiagnostics(
        db,
        Number(cursor),
        now,
        env.INSIGHTFLARE_SMART_INDEX_MODE === "managed" &&
          env.DEMO_MODE !== "1",
      ),
    );
  }

  if (request.method === "PATCH") {
    const parsed = policyUpdate.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return bad(
        "Invalid Smart Index policy",
        "smart_index_invalid_policy",
        request,
      );
    const { policy, ...candidate } = parsed.data;
    const updated = await changeSmartIndexPolicy(db, candidate, policy, now);
    return updated
      ? reply({ policy })
      : conflict(
          "The candidate changed. Reload the list.",
          "smart_index_version_conflict",
          request,
        );
  }

  if (request.method === "POST") {
    const parsed = candidateVersion.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return bad(
        "Invalid Smart Index candidate",
        "smart_index_invalid_candidate",
        request,
      );
    const sample = await sampleSmartIndexCandidate(db, parsed.data, now);
    return sample
      ? reply(sample)
      : conflict(
          "The candidate changed or cannot be sampled yet.",
          "smart_index_sample_unavailable",
          request,
        );
  }
  return na(request);
}

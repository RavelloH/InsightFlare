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
  changeSmartIndexEnabled,
  changeSmartIndexPolicy,
  changeSmartIndexSiteAutomation,
  PAYLOAD_INDEX_POLICIES,
  readSmartIndexDiagnostics,
  sampleSmartIndexCandidate,
  SMART_INDEX_STATUSES,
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

const enabledUpdate = z.object({ enabled: z.boolean() }).strict();

const siteUpdate = z
  .object({ siteId: z.string().min(1).max(128), automatic: z.boolean() })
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
    const status = z
      .enum(SMART_INDEX_STATUSES)
      .nullable()
      .safeParse(url.searchParams.get("status"));
    if (!status.success)
      return bad(
        "Invalid Smart Index status",
        "smart_index_invalid_status",
        request,
      );
    return reply(
      await readSmartIndexDiagnostics(db, Number(cursor), now, status.data),
    );
  }

  if (request.method === "PATCH") {
    const body: unknown = await request.json().catch(() => null);
    const toggle = enabledUpdate.safeParse(body);
    if (toggle.success) {
      await changeSmartIndexEnabled(db, toggle.data.enabled);
      return reply(toggle.data);
    }
    const site = siteUpdate.safeParse(body);
    if (site.success) {
      const { siteId, automatic } = site.data;
      return (await changeSmartIndexSiteAutomation(db, siteId, automatic))
        ? reply({ automatic })
        : conflict(
            "The site no longer exists. Reload the list.",
            "smart_index_site_unavailable",
            request,
          );
    }
    const parsed = policyUpdate.safeParse(body);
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

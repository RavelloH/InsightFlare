import type {
  CanvasCardBatchItem,
  CanvasCardSelection,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  copyCustomAnalysisSchema,
  createCustomAnalysisSchema,
  type CustomAnalysisDetail,
  listCustomAnalysesSchema,
  updateCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import { pageResponse } from "@/lib/pagination";
import { contentVersion } from "@/lib/resources/mutation/version";

const storageKey = "insightflare-demo-project-analyses-v1";
const maxAnalyses = 16;

function inProject(config: DashboardConfigV2, siteId: string) {
  return (
    serializeDashboardConfigV2(config) !== null &&
    config.cards.every((card) =>
      card.queries.every(
        ({ source }) => source.type === "site" && source.siteId === siteId,
      ),
    )
  );
}

function records(): CustomAnalysisDetail[] {
  try {
    const saved: unknown = JSON.parse(
      sessionStorage.getItem(storageKey) ?? "[]",
    );
    if (!Array.isArray(saved) || saved.length > maxAnalyses) return [];
    return saved.filter(
      (item): item is CustomAnalysisDetail =>
        typeof item?.id === "string" &&
        typeof item.siteId === "string" &&
        item.siteId.startsWith("demo-site-") &&
        typeof item.name === "string" &&
        typeof item.description === "string" &&
        typeof item.version === "string" &&
        Number.isSafeInteger(item.createdAt) &&
        Number.isSafeInteger(item.updatedAt) &&
        item.configVersion === 2 &&
        item.canEdit === true &&
        dashboardConfigV2Schema.safeParse(item.config).success &&
        inProject(item.config, item.siteId),
    );
  } catch {
    return [];
  }
}

export function demoAnalysisConfig(siteId: string, id: string) {
  return records().find((item) => item.siteId === siteId && item.id === id)
    ?.config;
}

/** Browser-tab storage is the only resource persistence in Demo. The same
 * config schema and exact source constraint also run in the query Worker. */
export async function handleDemoAnalysisResource(
  url: URL,
  method: string,
  input: unknown,
  version: string | null,
) {
  const siteId = url.searchParams.get("siteId");
  const analysisId = url.pathname.split("/")[4];
  const isCopy = url.pathname.endsWith("/copy");
  const fail = (status: number, code: string) => ({
    status,
    body: { ok: false as const, code },
  });
  const success = (data: unknown, status = 200) => ({
    status,
    body: { ok: true as const, data },
  });
  if (!siteId?.startsWith("demo-site-")) return fail(404, "not_found");
  const active = records();
  const found = active.find(
    ({ id, siteId: site }) => site === siteId && id === analysisId,
  );
  if (method === "GET" && analysisId)
    return found ? success(found) : fail(404, "not_found");
  if (method === "GET") {
    const params = listCustomAnalysesSchema.safeParse({
      search: url.searchParams.get("search") ?? undefined,
      sort: url.searchParams.get("sort") ?? undefined,
      limit: url.searchParams.has("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    if (!params.success) return fail(400, "invalid_input");
    const { search, limit, cursor, sort } = params.data;
    const start = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(start) || start < 0 || start > maxAnalyses)
      return fail(400, "invalid_cursor");
    const needle = search.toLowerCase();
    const matches = active
      .filter(
        (item) =>
          item.siteId === siteId &&
          (item.name.toLowerCase().includes(needle) ||
            item.description.toLowerCase().includes(needle)),
      )
      .sort((left, right) =>
        sort === "name"
          ? left.name.localeCompare(right.name, undefined, {
              sensitivity: "base",
            }) || left.id.localeCompare(right.id)
          : right.updatedAt - left.updatedAt || right.id.localeCompare(left.id),
      );
    const items = matches
      .slice(start, start + limit)
      .map(({ id, siteId, name, description, updatedAt }) => ({
        id,
        siteId,
        name,
        description,
        updatedAt,
      }));
    return success({
      ...pageResponse(
        items,
        limit,
        matches.length > start + limit ? String(start + limit) : null,
      ),
      canCreate: true,
    });
  }

  if (analysisId && !found) return fail(404, "not_found");
  if (found && '"' + found.version + '"' !== version)
    return fail(409, "conflict");
  if (method === "DELETE" && found) {
    sessionStorage.setItem(
      storageKey,
      JSON.stringify(active.filter((item) => item.id !== found.id)),
    );
    return success({ id: found.id });
  }

  const now = Math.floor(Date.now() / 1000);
  async function save(
    data: { name: string; description: string; config: DashboardConfigV2 },
    existing?: CustomAnalysisDetail,
  ) {
    if (!inProject(data.config, siteId!)) return fail(400, "invalid_config");
    if (!existing && active.length === maxAnalyses)
      return fail(429, "resource_limit");
    const next = {
      ...data,
      id: existing?.id ?? crypto.randomUUID(),
      siteId: siteId!,
      configVersion: 2 as const,
      canEdit: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      version: await contentVersion([existing?.id ?? null, data]),
    };
    const latest = records();
    if (
      existing &&
      latest.find(({ id }) => id === existing.id)?.version !== existing.version
    )
      return fail(409, "conflict");
    if (!existing && latest.length >= maxAnalyses)
      return fail(429, "resource_limit");
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([...latest.filter((item) => item.id !== next.id), next]),
    );
    return success(next, existing ? 200 : 201);
  }

  if (method === "POST" && isCopy && found) {
    const parsed = copyCustomAnalysisSchema.safeParse(input);
    if (!parsed.success) return fail(400, "invalid_input");
    const { config, description } = found;
    return save({ name: parsed.data.name, description, config });
  }
  if (method === "POST" && !analysisId) {
    const parsed = createCustomAnalysisSchema.safeParse(input);
    return parsed.success ? save(parsed.data) : fail(400, "invalid_input");
  }
  if (method === "PATCH" && found) {
    const parsed = updateCustomAnalysisSchema.safeParse(input);
    if (!parsed.success) return fail(400, "invalid_input");
    const {
      name = found.name,
      description = found.description,
      config = found.config,
    } = parsed.data;
    return save({ name, description, config }, found);
  }
  return fail(405, "invalid_input");
}

export async function readDemoAnalysisCards(
  siteId: string,
  cardIds: readonly string[],
  selection: CanvasCardSelection,
  config: DashboardConfigV2,
  signal: AbortSignal,
) {
  const { fetchDemoBrowserJson } = await import("@/lib/demo/transport/client");
  const params = new URLSearchParams({ siteId });
  for (const id of cardIds) params.append("cardId", id);
  return fetchDemoBrowserJson<{
    cards: readonly CanvasCardBatchItem<CanvasCardRead>[];
  }>("/api/private/custom-analyses/preview?" + params, signal, {
    method: "POST",
    body: { ...selection, config },
  });
}

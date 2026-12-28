import { z } from "zod";

import {
  createCustomAnalysisSchema,
  customAnalysisIdSchema,
  customAnalysisVersionSchema,
  updateCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis";
import {
  customAnalysisCardReadSchema,
  prepareCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis-interfaces";
import { ANALYSIS_PRESETS } from "@/lib/custom-dashboards/presets/analyses";
import { validateProjectCanvasConfig } from "@/lib/custom-dashboards/server/canvas-project-config";
import { runCustomAnalysisResource } from "@/lib/custom-dashboards/server/custom-analyses";
import {
  preparePrincipalCustomAnalysis,
  type PrincipalAnalysisProject,
  readPrincipalAnalysisCards,
} from "@/lib/custom-dashboards/server/custom-analysis-principal";
import type { Env } from "@/lib/edge/types";
import {
  previewResourceCreate,
  previewResourceUpdate,
} from "@/lib/resources/mutation/preview";

import { compactMcpCanvasCardResource } from "./canvas-card-wire";
import { schemas, type Tool } from "./contract";
import { extra } from "./operations";

const saveDraft = z.union([
  createCustomAnalysisSchema.extend({
    preview: customAnalysisCardReadSchema.optional(),
  }),
  createCustomAnalysisSchema.omit({ config: true }).extend({
    prepare: prepareCustomAnalysisSchema,
    preview: customAnalysisCardReadSchema.optional(),
  }),
  createCustomAnalysisSchema.pick({ name: true }).extend({
    copyFrom: z.strictObject({
      id: customAnalysisIdSchema,
      version: customAnalysisVersionSchema,
    }),
  }),
]);

function unbox<T>(
  result: { ok: true; data: T } | { ok: false; code: string },
): T {
  if (!result.ok)
    throw Error(
      result.code === "not_found" || result.code === "forbidden"
        ? "unavailable"
        : result.code === "invalid_config" || result.code === "version_required"
          ? "invalid_input"
          : result.code === "config_unavailable"
            ? "data_unavailable"
            : result.code,
    );
  return result.data;
}

export function mcpAnalysisPresets({
  search,
  limit,
  cursor,
}: {
  search: string;
  limit: number;
  cursor?: string;
}) {
  const lower = search.toLowerCase();
  const results = ANALYSIS_PRESETS.filter(({ id, title, description }) =>
    `${id} ${title} ${description}`.toLowerCase().includes(lower),
  );
  const after = cursor ? results.findIndex(({ id }) => id === cursor) : -1;
  if (cursor && after < 0) throw Error("invalid_cursor");
  const items = results.slice(after + 1, after + 1 + limit);
  const hasMore = results.length > after + 1 + limit;
  return {
    items,
    pagination: {
      limit,
      returned: items.length,
      hasMore,
      nextCursor: hasMore ? items.at(-1)!.id : null,
    },
  };
}

type Actions = {
  discover: z.output<typeof schemas.discover>;
  get_resource: z.output<typeof extra.get_resource.schema>;
  save_resource: z.output<typeof extra.save_resource.schema>;
  delete_resource: z.output<typeof extra.delete_resource.schema>;
};

type Operation = {
  [Action in keyof Actions]: { name: Action; input: Actions[Action] };
}[keyof Actions];

export function readMcpCustomAnalysisOperation(
  name: Tool,
  args: unknown,
): Operation | undefined {
  if (!args || typeof args !== "object") return undefined;
  const target = args as { type?: unknown; resourceType?: unknown };
  if (
    name === "discover" &&
    target.type === "resource" &&
    (target.resourceType === "custom_analysis" ||
      target.resourceType === "analysis_preset")
  )
    return { name, input: schemas.discover.parse(args) };
  if (target.type !== "custom_analysis") return undefined;
  if (name === "get_resource")
    return { name, input: extra.get_resource.schema.parse(args) };
  if (name === "save_resource")
    return { name, input: extra.save_resource.schema.parse(args) };
  if (name === "delete_resource")
    return { name, input: extra.delete_resource.schema.parse(args) };
  return undefined;
}

export async function runMcpCustomAnalysis(
  env: Env,
  access: PrincipalAnalysisProject,
  operation: Operation,
  signal: AbortSignal,
) {
  const run = (input: Parameters<typeof runCustomAnalysisResource>[2]) =>
    runCustomAnalysisResource(env, access, input);
  async function read(id: string) {
    const data = unbox(await run({ action: "read", id }));
    if (!("config" in data)) throw Error("unavailable");
    return data;
  }
  async function getCards(
    config: Awaited<ReturnType<typeof read>>["config"],
    revision: string,
    selection: z.output<typeof customAnalysisCardReadSchema>,
  ) {
    const { cards } = unbox(
      await readPrincipalAnalysisCards(
        env,
        access,
        config,
        revision,
        selection,
        signal,
      ),
    );
    return {
      cards: cards.map((entry) =>
        "data" in entry
          ? {
              cardId: entry.cardId,
              data: compactMcpCanvasCardResource({ data: entry.data }).data,
            }
          : entry,
      ),
    };
  }
  if (operation.name === "discover") {
    const { resourceType, limit, search, cursor } = operation.input;
    return resourceType === "analysis_preset"
      ? mcpAnalysisPresets({ limit, search, cursor })
      : unbox(await run({ action: "list", data: { limit, search, cursor } }));
  }
  if (operation.name === "get_resource") {
    const { view, id, cardId, cardIds, timeRange, includeReferences } =
      operation.input;
    if (
      includeReferences ||
      (view === "definition" && (cardId || cardIds || timeRange)) ||
      (view !== "definition" && !cardId && !cardIds)
    )
      throw Error("invalid_input");
    const detail = await read(id);
    if (view === "definition") return { data: detail, version: detail.version };
    const data = await getCards(
      detail.config,
      detail.version,
      customAnalysisCardReadSchema.parse({
        timeRange,
        cardIds: cardIds ?? [cardId],
      }),
    );
    return view === "both"
      ? { definition: detail, data, version: detail.version }
      : { data };
  }
  if (!access.site.canManage) throw Error("unavailable");
  if (operation.name === "delete_resource") {
    const { id, confirmId, expectedVersion } = operation.input;
    if (!confirmId) {
      const detail = await read(id);
      return {
        valid: true,
        executed: false,
        version: detail.version,
        preview: {
          action: "archive",
          type: "custom_analysis",
          id,
          versionReserved: false,
        },
      };
    }
    if (confirmId !== id) throw Error("invalid_input");
    signal.throwIfAborted();
    return {
      executed: true,
      data: unbox(
        await run({ action: "archive", id, version: expectedVersion }),
      ),
    };
  }
  const { action, id, expectedVersion, dryRun, data, idempotencyKey } =
    operation.input;
  if (action === "update") {
    if (!id || idempotencyKey) throw Error("invalid_input");
    const patch = updateCustomAnalysisSchema.parse(data);
    if (dryRun) {
      const previous = await read(id);
      if (expectedVersion && previous.version !== expectedVersion)
        throw Error("conflict");
      if (
        patch.config &&
        (!access.authorizeConfig(patch.config) ||
          !(
            await validateProjectCanvasConfig(
              patch.config,
              {
                kind: "site",
                siteId: access.site.id,
                revision: previous.version,
              },
              access.authorizeQuery,
            )
          ).ok)
      )
        throw Error("invalid_input");
      return previewResourceUpdate(
        "custom_analysis",
        previous,
        patch,
        previous.version,
      );
    }
    signal.throwIfAborted();
    return {
      executed: true,
      data: unbox(
        await run({ action, id, version: expectedVersion, data: patch }),
      ),
    };
  }
  if (id || expectedVersion || (!dryRun && !idempotencyKey))
    throw Error("invalid_input");
  const parsed = saveDraft.parse(data);
  if ("copyFrom" in parsed) {
    if (dryRun) {
      const detail = await read(parsed.copyFrom.id);
      if (detail.version !== parsed.copyFrom.version) throw Error("conflict");
      return previewResourceCreate("custom_analysis", {
        ...parsed,
        config: detail.config,
      });
    }
    signal.throwIfAborted();
    return {
      executed: true,
      data: unbox(
        await run({
          action: "copy",
          id: parsed.copyFrom.id,
          version: parsed.copyFrom.version,
          data: { name: parsed.name },
          idempotencyKey,
        }),
      ),
    };
  }
  let configuration;
  let catalog;
  if ("prepare" in parsed) {
    const prepared = await preparePrincipalCustomAnalysis(
      env,
      access,
      parsed.prepare,
      signal,
    );
    if (!prepared.ok) throw Error("invalid_input");
    configuration = prepared.config;
    catalog = prepared.catalog;
  } else configuration = parsed.config;
  const config = createCustomAnalysisSchema.parse({
    name: parsed.name,
    description: parsed.description,
    config: configuration,
  });
  if (dryRun) {
    const checked = await validateProjectCanvasConfig(
      config.config,
      {
        kind: "site",
        siteId: access.site.id,
        revision: "draft",
      },
      access.authorizeQuery,
    );
    if (!checked.ok || !access.authorizeConfig(config.config))
      throw Error("invalid_input");
    return {
      ...previewResourceCreate("custom_analysis", config),
      config: checked.config,
      ...(catalog ? { catalog } : {}),
      ...(parsed.preview
        ? { data: await getCards(checked.config, "draft", parsed.preview) }
        : {}),
    };
  }
  if (parsed.preview) throw Error("invalid_input");
  signal.throwIfAborted();
  return {
    executed: true,
    ...(catalog ? { catalog } : {}),
    data: unbox(await run({ action, data: config, idempotencyKey })),
  };
}

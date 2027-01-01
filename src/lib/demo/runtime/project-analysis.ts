import {
  applyCanvasCardSelection,
  parseCanvasCardReference,
  previewCanvasCardSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { parseCanvasFactBrushSelection } from "@/lib/custom-dashboards/query/canvas-fact-brush";
import { readCanvasCardBatch } from "@/lib/custom-dashboards/server/canvas-card-batch";
import { validateProjectCanvasConfig } from "@/lib/custom-dashboards/server/canvas-project-config";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { isDemoDashboardPreviewPost } from "@/lib/demo/transport/protocol";

import { readDemoCanvasCardData } from "./canvas-card-data";

export async function readDemoProjectAnalysis(url: URL, input: unknown) {
  const params = url.searchParams;
  const siteId = params.get("siteId") ?? "";
  const failure = {
    status: 400,
    payload: { ok: false, code: "invalid_config" },
  };
  if (
    !isDemoDashboardPreviewPost(url.pathname + url.search, "POST") ||
    !DEMO_SITE_PROFILES.some((site) => site.id === siteId)
  )
    return failure;
  const parsed = previewCanvasCardSchema.safeParse(input);
  if (!parsed.success) return failure;
  const { config, ...selection } = parsed.data;
  const validated = await validateProjectCanvasConfig(
    config,
    { kind: "site", siteId, revision: "demo" },
    async () => ["demo-project", siteId],
    { preview: true },
  );
  const reference = parseCanvasCardReference(selection.reference);
  const selected = parseCanvasFactBrushSelection(selection.filterDsl);
  if (!validated.ok || reference === null || !selected) return failure;
  const scoped = applyCanvasCardSelection(validated.config, {
    ...selection,
    filterDsl: selected.filterDsl,
  });
  const nowMs = Date.now();
  const cards = await readCanvasCardBatch(
    scoped,
    params.getAll("cardId"),
    (card, scheduler) =>
      readDemoCanvasCardData({
        config: scoped,
        card,
        nowMs,
        scheduler,
        timeRange: selection.timeRange,
        interval: selection.interval,
        reference,
        factBrush: selected.factBrush,
      }),
  );
  return { status: 200, payload: { cards } };
}

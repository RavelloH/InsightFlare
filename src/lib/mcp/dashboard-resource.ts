import { runDashboardResource as runResource } from "@/lib/custom-dashboards/server/resource-service";

import { compactMcpCanvasCardResource } from "./canvas-card-wire";

export type {
  DashboardAccess,
  DashboardSubject,
} from "@/lib/custom-dashboards/server/resource-service";
export {
  dashboardWriteSchemaLinks,
  dashboardWriteSchemas,
} from "@/lib/custom-dashboards/server/resource-service";
export {
  dashboardWriteSchemaModule,
  schemaLinks,
} from "@/lib/custom-dashboards/server/write-schemas";

export async function runDashboardResource(
  ...args: Parameters<typeof runResource>
) {
  const result = await runResource(...args);
  // A draft's data takes the same compact form as that of a saved card.
  if ("preview" in result && typeof result.preview === "object") {
    const { preview } = result;
    if (!("cardData" in preview) || !preview.cardData) return result;
    const { data: cardData } = compactMcpCanvasCardResource({
      data: preview.cardData,
    });
    return { ...result, preview: { ...preview, cardData } };
  }
  if (
    args[2] !== "get_resource" ||
    !("data" in result) ||
    !result.data ||
    !("datasets" in result.data)
  )
    return result;
  return compactMcpCanvasCardResource({ ...result, data: result.data });
}

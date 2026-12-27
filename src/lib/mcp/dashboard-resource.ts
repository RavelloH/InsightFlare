import {
  dashboardResourceSchemaModule,
  runDashboardResource as runResource,
} from "@/lib/custom-dashboards/server/resource-service";
import { dashboardWriteSchemaModule as canvasSchemaModule } from "@/lib/custom-dashboards/server/write-schemas";

import { compactMcpCanvasCardResource } from "./canvas-card-wire";

export type {
  DashboardAccess,
  DashboardSubject,
} from "@/lib/custom-dashboards/server/resource-service";
export { dashboardCardReadIds } from "@/lib/custom-dashboards/server/resource-service";
export {
  dashboardWriteSchemaLinks,
  dashboardWriteSchemas,
} from "@/lib/custom-dashboards/server/resource-service";
export { schemaLinks } from "@/lib/custom-dashboards/server/write-schemas";

export function dashboardWriteSchemaModule(item: string) {
  return dashboardResourceSchemaModule(item) ?? canvasSchemaModule(item);
}

export async function runDashboardResource(
  ...args: Parameters<typeof runResource>
) {
  const result = await runResource(...args);
  // A draft's data takes the same compact form as that of a saved card.
  if ("preview" in result && typeof result.preview === "object") {
    const { preview } = result;
    if ("cardResults" in preview && preview.cardResults) {
      return {
        ...result,
        preview: {
          ...preview,
          cardResults: preview.cardResults.map(
            (data) => compactMcpCanvasCardResource({ data }).data,
          ),
        },
      };
    }
    if (!("cardData" in preview) || !preview.cardData) return result;
    const { data: cardData } = compactMcpCanvasCardResource({
      data: preview.cardData,
    });
    return { ...result, preview: { ...preview, cardData } };
  }
  if (
    args[2] === "get_resource" &&
    "data" in result &&
    result.data &&
    "cards" in result.data &&
    !("cardCount" in result.data)
  ) {
    return {
      ...result,
      data: {
        cards: result.data.cards.map(
          (data) => compactMcpCanvasCardResource({ data }).data,
        ),
      },
    };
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

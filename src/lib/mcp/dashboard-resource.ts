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
  if (
    args[2] !== "get_resource" ||
    !("data" in result) ||
    !result.data ||
    !("datasets" in result.data)
  )
    return result;
  return compactMcpCanvasCardResource({ ...result, data: result.data });
}

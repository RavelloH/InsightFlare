import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import type {
  CanvasCardRead,
  CanvasQueryRead,
} from "@/lib/custom-dashboards/server/card-data";

const encoding = "typed-dataset-refs-v1";
const canvasCardReceipts = new WeakMap<
  object,
  Pick<CanvasCardRead, "cardId" | "status">
>();

function queryReference(query: CanvasQueryRead) {
  if (query.status === "error") return query;
  const { current, reference, ...summary } = query;
  return {
    ...summary,
    datasetId: current.id,
    ...(reference ? { referenceDatasetId: reference.id } : {}),
  };
}

/** MCP V2 alone sends canonical typed tables once, retaining stable query
 * associations and all transform, authorization, and completeness details. */
export function compactMcpCanvasCardResource<
  T extends { data: CanvasCardRead },
>(resource: T) {
  const { data, ...envelope } = resource;
  const result = {
    ...envelope,
    data: {
      ...data,
      datasetEncoding: encoding,
      queries: data.queries.map(queryReference),
    },
  };
  canvasCardReceipts.set(result, { cardId: data.cardId, status: data.status });
  return result;
}

/** Only server-projected results from the authenticated MCP dashboard path
 * qualify. A caller cannot request this fallback by providing JSON markers. */
export function boundedMcpCanvasCardReceipt<T>(result: T, budget: number) {
  if (!result || typeof result !== "object") return null;
  const receipt = canvasCardReceipts.get(result);
  if (!receipt) return null;
  const output = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          type: "canvas_card_data_reference",
          datasetEncoding: encoding,
          ...receipt,
          dataAt: "structuredContent.data",
        }),
      },
    ],
    structuredContent: result,
  };
  return serializedUtf8ByteLength(output) <= budget ? output : null;
}

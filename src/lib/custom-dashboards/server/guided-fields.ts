import {
  answerable,
  coverage,
  eventFields,
  GUIDED_FIELDS,
  type GuidedFields,
  pairCandidates,
  sensitiveField,
} from "@/lib/custom-dashboards/presets/guided";
import type { QueryContext, QueryTime } from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import { eventCatalog } from "./custom-analysis-principal";

/**
 * What the generator asks about one event: its fields with their most frequent
 * values, and what its records carry besides them. Two reads whatever the
 * number of fields. The values of a sensitive field never leave the server.
 */
export async function readGuidedAnalysisFields(
  env: Env,
  authority: QueryContext,
  eventKey: string,
  time: QueryTime,
  signal: AbortSignal,
): Promise<
  | { ok: true; data: GuidedFields }
  | { ok: false; code: "forbidden" | "data_unavailable" }
> {
  const catalog = eventCatalog(env, authority);
  if (!catalog) return { ok: false, code: "forbidden" };
  const { context, runtime } = catalog;
  const read = async (
    mode:
      | { catalogMode: "field-samples" }
      | {
          catalogMode: "field-twins";
          fieldPairs: readonly (readonly [string, string])[];
        },
  ) => {
    const result = await runtime.execute(
      "event-fields",
      { context, time, eventKey, ...mode },
      { signal, capturedAtMs: time.capturedAtMs },
    );
    signal.throwIfAborted();
    return result.ok ? result.data : null;
  };
  const samples = (await read({ catalogMode: "field-samples" }))?.samples;
  if (!samples) return { ok: false, code: "data_unavailable" };
  const fields = eventFields(samples.fields).map((field) =>
    answerable(field) && !sensitiveField(eventKey, field.path)
      ? field
      : { ...field, values: [], moreValues: false },
  );
  // Those of the fields shown at first, then those of all of them.
  const pairs = new Map(
    [fields.slice(0, GUIDED_FIELDS), fields]
      .flatMap((shown) => pairCandidates(eventKey, shown))
      .map(([first, second]) => [
        first.path + "\n" + second.path,
        [first.path, second.path] as const,
      ]),
  );
  const fieldPairs = [...pairs.values()];
  // A failed check only means that no field is known to repeat another.
  const same = fieldPairs.length
    ? (await read({ catalogMode: "field-twins", fieldPairs }))?.twins
    : undefined;
  return {
    ok: true,
    data: {
      fields,
      context: {
        visitors: coverage(samples.sources, "visitors"),
        sessions: coverage(samples.sources, "sessions"),
        pages:
          !samples.sources.length ||
          samples.sources.some(({ pages }) => pages > 0),
        twins: fieldPairs.filter((_, index) => same?.[index]),
      },
      open: samples.moreFields,
    },
  };
}

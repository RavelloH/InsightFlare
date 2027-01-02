import {
  maskedExamples,
  personalPaths,
} from "@/lib/custom-dashboards/presets/examples";
import {
  answerable,
  coverage,
  eventFields,
  GUIDED_FIELDS,
  type GuidedFields,
  pairCandidates,
  sensitiveField,
  withheldField,
} from "@/lib/custom-dashboards/presets/guided";
import type { QueryContext, QueryTime } from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import { eventCatalog } from "./custom-analysis-principal";

/** One read compares no more pairs than one row of its result has columns for.
 * It goes over every record, so that there is never a second one. */
const MAX_PAIRS = 32;

/**
 * What the generator asks about one event: its fields with their most frequent
 * values, what its records carry besides them, and a few of its latest records.
 * At most two passes over the records whatever the number of fields. What is
 * personal never leaves the server.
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
      | { catalogMode: "field-samples" | "payloads" }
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
  const [found, latest] = await Promise.all([
    read({ catalogMode: "field-samples" }),
    // Without records to show, everything else works as well.
    read({ catalogMode: "payloads" }).catch(() => null),
  ]);
  signal.throwIfAborted();
  const samples = found?.samples;
  if (!samples) return { ok: false, code: "data_unavailable" };
  // What the most frequent values do not show, a single record may.
  const payloads = latest?.payloads?.map(({ payload }) => payload) ?? [];
  const personal = personalPaths(payloads);
  const fields = eventFields(samples.fields).map((field) => {
    if (answerable(field))
      return withheldField(eventKey, field, personal.has(field.path));
    // Neither the elements of a list nor two types make one set of values.
    const { distinct: _, ...counted } = field;
    return { ...counted, values: [], moreValues: false };
  });
  // Those of the fields shown at first, then those of every further step.
  const steps = Array.from(
    { length: Math.max(1, Math.ceil(fields.length / GUIDED_FIELDS)) },
    (_, index) => fields.slice(0, (index + 1) * GUIDED_FIELDS),
  );
  const pairs = new Map(
    steps
      .flatMap((shown) => pairCandidates(eventKey, shown))
      .map(([first, second]) => [
        first.path + "\n" + second.path,
        [first.path, second.path] as const,
      ]),
  );
  const fieldPairs = [...pairs.values()].slice(0, MAX_PAIRS);
  // A failed check only means that no field is known to repeat another.
  const same =
    (fieldPairs.length
      ? await read({ catalogMode: "field-twins", fieldPairs })
      : null
    )?.twins ?? [];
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
        distinct: {
          // Two sources may share one, so these are never too few.
          visitors: samples.sources.reduce(
            (sum, row) => sum + row.distinctVisitors,
            0,
          ),
          sessions: samples.sources.reduce(
            (sum, row) => sum + row.distinctSessions,
            0,
          ),
        },
        records: samples.sources.reduce((sum, row) => sum + row.events, 0),
        twins: fieldPairs.filter((_, index) => same[index] === true),
      },
      examples: maskedExamples(payloads, (path, value) =>
        sensitiveField(eventKey, path, typeof value === "number"),
      ),
      open: samples.moreFields,
    },
  };
}

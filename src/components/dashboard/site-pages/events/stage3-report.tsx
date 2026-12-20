import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import { fetchEventTypeFieldValues } from "@/lib/dashboard/client/data/events";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  STAGE3_REPORT_KEYS as K,
  type Stage3ReportKind,
} from "@/lib/dashboard/stage3-report-keys";
import type { EventFieldValueStat } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";
type Input = { siteId: string; window: TimeWindow; filters: FilterDocument };
type Labels = AppMessages["events"]["stage3Reports"];

/** Keep the selection exhaustive and the translated report groups explicit. */
export function selectStage3ReportLabels(
  labels: Labels,
  kind: Stage3ReportKind,
) {
  switch (kind) {
    case "pwa":
      return labels.pwa;
    case "print":
      return labels.print;
    case "network":
      return labels.network;
    case "files":
      return labels.files;
  }
}
type Shape = {
  key: string;
  path: string;
  type: "string" | "number" | "boolean";
  limit: number;
  enum?: readonly (string | boolean)[];
  milliseconds?: boolean;
};
const schema = {
  pwa: [
    {
      key: K.pwa[0],
      path: "/outcome",
      type: "string",
      limit: 3,
      enum: ["shown", "accepted", "dismissed"],
    },
    {
      key: K.pwa[1],
      path: "/source",
      type: "string",
      limit: 2,
      enum: ["browser_event", "app_confirmed"],
    },
    {
      key: K.pwa[2],
      path: "/displayMode",
      type: "string",
      limit: 3,
      enum: ["standalone", "fullscreen", "minimal_ui"],
    },
  ],
  print: [
    {
      key: K.print[0],
      path: "/action",
      type: "string",
      limit: 2,
      enum: ["dialog_opened", "dialog_closed"],
    },
    { key: K.print[0], path: "/contentKey", type: "string", limit: 10 },
  ],
  network: [
    {
      key: K.network[0],
      path: "/state",
      type: "string",
      limit: 2,
      enum: ["offline", "online"],
    },
    {
      key: K.network[0],
      path: "/offlineDurationMs",
      type: "number",
      limit: 10,
      milliseconds: true,
    },
    {
      key: K.network[0],
      path: "/effectiveType",
      type: "string",
      limit: 4,
      enum: ["slow_2g", "2g", "3g", "4g"],
    },
    {
      key: K.network[0],
      path: "/saveData",
      type: "boolean",
      limit: 2,
      enum: [true, false],
    },
  ],
  files: [
    {
      key: K.files[0],
      path: "/category",
      type: "string",
      limit: 8,
      enum: [
        "image",
        "video",
        "audio",
        "document",
        "archive",
        "mixed",
        "other",
        "unknown",
      ],
    },
    { key: K.files[0], path: "/count", type: "number", limit: 10 },
    {
      key: K.files[0],
      path: "/sizeBucket",
      type: "string",
      limit: 5,
      enum: [
        "under_100kb",
        "100kb_1mb",
        "1mb_10mb",
        "10mb_100mb",
        "over_100mb",
      ],
    },
    { key: K.files[0], path: "/inputKey", type: "string", limit: 10 },
  ],
} satisfies Record<Stage3ReportKind, Shape[]>;
const configuredKey = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value);
const projectedValue = (shape: Shape, v: EventFieldValueStat["value"]) =>
  shape.enum
    ? shape.enum.some((x) => x === v)
    : shape.type === "number"
      ? typeof v === "number" &&
        Number.isSafeInteger(v) &&
        (shape.milliseconds ? v >= 0 && v <= 86400000 : v >= 1 && v <= 100)
      : configuredKey(v);
export async function readStage3Report(
  kind: Stage3ReportKind,
  { siteId, window, filters }: Input,
  signal?: AbortSignal,
) {
  const shapes: Shape[] = schema[kind];
  return Promise.all(
    shapes.map(async (shape) => {
      const r = await fetchEventTypeFieldValues(
        siteId,
        window,
        shape.key,
        shape.path,
        shape.type,
        filters,
        { signal, limit: shape.limit, preserveErrors: true },
      );
      if (!r.ok) throw Error("observation_values_unavailable");
      return {
        shape,
        rows: r.data.items.filter((row) => projectedValue(shape, row.value)),
      };
    }),
  );
}
export function Stage3Report({
  kind,
  labels,
  locale,
  ...input
}: Input & { kind: Stage3ReportKind; labels: Labels; locale: string }) {
  const panel = selectStage3ReportLabels(labels, kind);
  const q = useQuery({
    queryKey: [
      "stage3-observations",
      kind,
      input.siteId,
      input.window,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) => readStage3Report(kind, input, signal),
    enabled:
      typeof globalThis.window !== "undefined" &&
      !input.siteId.startsWith("public:"),
  });
  const number = new Intl.NumberFormat(locale),
    unit = new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "short",
    });
  const format = (shape: Shape, value: EventFieldValueStat["value"]) => {
    if (typeof value === "number")
      return shape.milliseconds ? unit.format(value) : number.format(value);
    const enumLabels = labels.values as Record<string, string>;
    return shape.enum
      ? (enumLabels[String(value)] ?? String(value))
      : String(value);
  };
  return (
    <Card aria-busy={q.isPending} data-observation-report={kind}>
      <CardHeader>
        <CardTitle>{panel.title}</CardTitle>
        <CardDescription>{panel.note}</CardDescription>
      </CardHeader>
      <CardContent>
        {q.isError ? (
          <p className="text-sm text-muted-foreground">{labels.unavailable}</p>
        ) : q.data ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {q.data.map(({ shape, rows }, index) => (
              <section key={shape.path} className="space-y-2">
                <h4 className="text-sm font-medium">{panel.fields[index]}</h4>
                {rows.length ? (
                  <ul className="space-y-1">
                    {rows.map((row) => (
                      <li
                        className="flex justify-between gap-3 text-sm"
                        key={String(row.value)}
                      >
                        <span className="break-all">
                          {format(shape, row.value)}
                        </span>
                        <span
                          aria-label={
                            labels.records + ": " + number.format(row.events)
                          }
                          className="tabular-nums"
                        >
                          {number.format(row.events)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {labels.noValues}
                  </p>
                )}
              </section>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

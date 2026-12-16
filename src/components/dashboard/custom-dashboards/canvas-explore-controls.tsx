import { useState } from "react";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import {
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy } from "./canvas-editor-copy";

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
const timeBuckets = ["minute", "hour", "day", "week", "month"] as const;
const eventDimensions = ["none", "key", "source", "occurredAt"] as const;
const countEntities = ["event", "visit", "session", "visitor"] as const;

function Value({
  label,
  value,
  values,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly values: readonly string[];
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {values.map((item) => (
            <SelectItem key={item} value={item}>
              {item}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}

export function CanvasExploreControls({
  query,
  locale,
  onChange,
}: {
  readonly query: Explore;
  readonly locale: Locale;
  readonly onChange: (query: Explore) => void;
}) {
  const [issue, setIssue] = useState<string>();
  const definition = query.definition;
  const copy = (name: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, name);
  const apply = (update: Record<string, unknown>) => {
    const next = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: { ...definition, ...update },
    });
    if (next.success && next.data.kind === "explore") {
      setIssue(undefined);
      onChange(next.data);
    } else if (!next.success) {
      setIssue(
        next.error.issues
          .map((error) => `${error.path.join(".")}: ${error.message}`)
          .join("; "),
      );
    }
  };
  const bucket = definition.interval;
  const applyDimension = (
    field: string,
    kind: "visit" | "event",
    isTime: boolean,
  ) => {
    const current = definition.dimensions;
    const first = current[0];
    const remaining = current.slice(1);
    const dimensions =
      field === "none"
        ? remaining
        : [{ id: first?.id ?? "group", field: { kind, field } }, ...remaining];
    const requiresTime =
      isTime ||
      dimensions.some(
        ({ field }) =>
          "field" in field &&
          (field.field === "visitedAt" || field.field === "occurredAt"),
      );
    apply({
      dimensions,
      interval: requiresTime ? (bucket ?? "day") : undefined,
      ...(definition.sort &&
      !dimensions.some(({ id }) => id === definition.sort?.id) &&
      definition.sort.id === first?.id
        ? { sort: undefined }
        : {}),
    });
  };
  const firstMeasure = definition.measures[0];
  const firstDimension = definition.dimensions[0]?.field;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {definition.source === "visit" ? (
        <>
          {firstMeasure?.operation === "metric" ? (
            <Value
              label={copy("metricField")}
              value={firstMeasure.metric}
              values={VISIT_EXPLORE_METRICS}
              onChange={(metric) =>
                apply({
                  measures: [
                    { ...firstMeasure, metric },
                    ...definition.measures.slice(1),
                  ],
                })
              }
            />
          ) : null}
          {!firstDimension || firstDimension.kind === "visit" ? (
            <Value
              label={copy("dimensionField")}
              value={firstDimension?.field ?? "none"}
              values={["none", ...VISIT_EXPLORE_DIMENSIONS]}
              onChange={(field) =>
                applyDimension(field, "visit", field === "visitedAt")
              }
            />
          ) : null}
        </>
      ) : (
        <>
          {firstMeasure?.operation === "count" ? (
            <Value
              label={copy("metricField")}
              value={firstMeasure.entity}
              values={countEntities}
              onChange={(entity) =>
                apply({
                  measures: [
                    { ...firstMeasure, entity },
                    ...definition.measures.slice(1),
                  ],
                })
              }
            />
          ) : null}
          {!firstDimension || firstDimension.kind === "event" ? (
            <Value
              label={copy("dimensionField")}
              value={firstDimension?.field ?? "none"}
              values={eventDimensions}
              onChange={(field) =>
                applyDimension(field, "event", field === "occurredAt")
              }
            />
          ) : null}
          <Label className="grid gap-1.5">
            <span>{copy("target")}</span>
            <Input
              defaultValue={(definition.eventTargets ?? [])
                .filter((target) => typeof target === "string")
                .join(", ")}
              placeholder="custom:event"
              onBlur={(event) => {
                if (
                  (definition.eventTargets ?? []).some(
                    (target) => typeof target !== "string",
                  )
                )
                  return;
                const targets = event.target.value
                  .split(",")
                  .map((target) => target.trim())
                  .filter(Boolean);
                apply({ eventTargets: targets.length ? targets : undefined });
              }}
            />
          </Label>
        </>
      )}
      {bucket ? (
        <Value
          label={copy("bucket")}
          value={bucket}
          values={timeBuckets}
          onChange={(interval) => apply({ interval })}
        />
      ) : null}
      {issue ? (
        <p role="alert" className="text-sm text-destructive sm:col-span-2">
          {issue}
        </p>
      ) : null}
    </div>
  );
}

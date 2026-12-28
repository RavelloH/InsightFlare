import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { useQuery } from "@tanstack/react-query";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import { presetChoiceValues } from "@/lib/custom-dashboards/presets/instantiate";
import type {
  CardPresetDefinition,
  CardPresetParam,
  CardPresetValue,
  CardPresetValues,
} from "@/lib/custom-dashboards/presets/types";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import { fetchEventTypeFields } from "@/lib/dashboard/client/data/events";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EventField } from "@/lib/dashboard-api/contract/types/events";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasValueLabel } from "./canvas-editor-copy";
import { Growing, Reveal } from "./canvas-editor-motion";
import { Choice, type Option } from "./canvas-form-parts";
import { SourcePicker } from "./canvas-source-picker";
import { siteGoalsQueryOptions } from "./card-data";
import type { SourceCatalog } from "./source-catalog";

type ParamOf<Kind extends CardPresetParam["kind"]> = Extract<
  CardPresetParam,
  { kind: Kind }
>;
type ResourceParam = ParamOf<"event" | "property" | "goal" | "funnel">;
type PropertyFields = readonly Pick<EventField, "path" | "valueType">[];

const LIST_DAYS = 30;
/** The dashboard's range, widened so a short one still lists what exists. */
export function presetResourceWindow({
  timeRange,
}: CanvasCardSelection): TimeWindow {
  const range = timeRange?.kind === "absolute" ? timeRange : undefined;
  // Whole hours, so the same list is not asked for again on every render.
  const to = range
    ? Date.parse(range.to)
    : Math.ceil(Date.now() / 3_600_000) * 3_600_000;
  return {
    preset: "custom",
    from: Math.min(
      range ? Date.parse(range.from) : to,
      to - LIST_DAYS * 86_400_000,
    ),
    to,
    interval: "day",
    timeZone: timeRange?.timeZone ?? "UTC",
  };
}

/** What a site has to choose from: its events, their properties, its goals
 * or its funnels. Each list is read only by the field that needs it. */
function usePresetResources(
  param: ResourceParam,
  siteId: string,
  event: string,
  selection: CanvasCardSelection,
  propertyFields?: PropertyFields,
) {
  const window = presetResourceWindow(selection);
  const range = [window.from, window.to, window.timeZone];
  const events = useQuery({
    queryKey: ["custom-dashboard", "preset-events", siteId, ...range],
    queryFn: async ({ signal }): Promise<Option[]> =>
      (
        await fetchEventTypesTab(siteId, window, undefined, {
          limit: 100,
          signal,
        })
      ).items.map((item) => {
        const {
          label,
          eventKey: key,
          kind,
        } = item as {
          label: string;
          eventKey?: string;
          kind?: string;
        };
        return {
          id: key ?? eventKey(label, false),
          label: eventDisplayLabel(label, kind),
        };
      }),
    enabled: param.kind === "event" && Boolean(siteId),
    staleTime: 60_000,
  });
  const properties = useQuery({
    queryKey: ["custom-dashboard", "preset-fields", siteId, event, ...range],
    queryFn: async ({ signal }) => {
      const parsed = parseEventKey(event);
      const { data } = await fetchEventTypeFields(
        siteId,
        window,
        parsed?.system ? event : parsed?.name,
        undefined,
        { limit: 100, signal, eventKey: parsed ? event : undefined },
      );
      return data.items;
    },
    enabled:
      param.kind === "property" &&
      propertyFields === undefined &&
      Boolean(siteId && event),
    staleTime: 60_000,
  });
  const goals = useQuery(siteGoalsQueryOptions(siteId, param.kind === "goal"));
  const funnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", siteId],
    queryFn: ({ signal }) => fetchFunnels(siteId, { signal }),
    enabled: param.kind === "funnel" && Boolean(siteId),
    staleTime: 60_000,
  });
  const named = (items: readonly { id: string; name: string }[] = []) =>
    items.map(({ id, name }) => ({ id, label: name }));
  switch (param.kind) {
    case "event":
      return { query: events, options: events.data ?? [] };
    case "property":
      return {
        query: properties,
        options: (propertyFields ?? properties.data ?? [])
          .filter(({ valueType }) => valueType === param.valueType)
          .map(({ path }) => ({ id: path, label: path.replace(/^\//, "") })),
      };
    case "goal":
      return { query: goals, options: named(goals.data?.data.items) };
    case "funnel":
      return { query: funnels, options: named(funnels.data?.data.items) };
  }
}

function ResourceField({
  param,
  label,
  values,
  selection,
  messages,
  propertyFields,
  onChange,
}: {
  readonly param: ResourceParam;
  readonly label: string;
  readonly values: CardPresetValues;
  readonly selection: CanvasCardSelection;
  readonly messages: AppMessages;
  readonly propertyFields?: PropertyFields;
  readonly onChange: (value: string) => void;
}) {
  const copy = messages.customDashboards.presets;
  const source = values[param.source];
  const siteId =
    typeof source === "object" && source.type === "site" ? source.siteId : "";
  const event = param.kind === "property" ? values[param.event] : undefined;
  const { query, options } = usePresetResources(
    param,
    siteId,
    String(event ?? ""),
    selection,
    propertyFields,
  );
  const empty = {
    event: copy.emptyEvents,
    property: copy.emptyProperties,
    goal: copy.emptyGoals,
    funnel: copy.emptyFunnels,
  }[param.kind];
  const state = query.isError
    ? "failed"
    : query.isSuccess && !options.length
      ? "empty"
      : "ready";
  return (
    // A column rather than a grid, whose gap an empty message cannot close.
    <div className="flex min-w-0 flex-col gap-1.5">
      <Choice
        label={label}
        value={String(values[param.id] ?? "")}
        placeholder={query.isFetching ? messages.common.loading : copy.select}
        options={options}
        onChange={onChange}
      />
      <Reveal id={state} empty={state === "ready"} pull="-mt-1.5">
        {state === "failed" ? (
          <p role="alert" className="text-xs text-destructive">
            {copy.loadFailed}{" "}
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => void query.refetch()}
            >
              {copy.retry}
            </Button>
          </p>
        ) : state === "empty" ? (
          <p className="text-xs text-muted-foreground">{empty}</p>
        ) : null}
      </Reveal>
    </div>
  );
}

/** A number as it is typed; a percentage is stored as a ratio. */
function NumberField({
  param,
  label,
  value,
  onChange,
}: {
  readonly param: ParamOf<"number">;
  readonly label: string;
  readonly value: CardPresetValue | undefined;
  readonly onChange: (value: number | undefined) => void;
}) {
  const scale = param.percent ? 100 : 1;
  const [text, setText] = useState(() =>
    typeof value === "number" ? String(+(value * scale).toPrecision(12)) : "",
  );
  const valid =
    typeof value === "number" && value >= param.min && value <= param.max;
  return (
    <Label className="grid min-w-0 content-start gap-1.5">
      <span>
        {label}
        {param.percent ? " (%)" : ""}
      </span>
      <Input
        type="number"
        inputMode="decimal"
        step="any"
        min={param.min * scale}
        max={param.max * scale}
        aria-invalid={(text !== "" && !valid) || undefined}
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          const typed = Number(next);
          onChange(
            next.trim() && Number.isFinite(typed) ? typed / scale : undefined,
          );
        }}
      />
    </Label>
  );
}

/** Words for a choice's values, from where each vocabulary is translated. */
function choiceLabel(
  vocabulary: ParamOf<"choice">["vocabulary"],
  value: string,
  messages: AppMessages,
  locale: Locale,
) {
  const { definitions, dimensions } = messages.customDashboards;
  if (vocabulary === "definition")
    return (definitions as Record<string, string>)[value] ?? value;
  if (vocabulary === "dimension")
    return (dimensions as Record<string, string>)[value] ?? value;
  return vocabulary === "stat" && value !== "avg"
    ? value.toUpperCase()
    : canvasValueLabel(value, locale);
}

/** Answers that name something of a source or event no longer chosen. */
export function changePresetValue(
  preset: Pick<CardPresetDefinition, "params">,
  values: CardPresetValues,
  id: string,
  value: CardPresetValue | undefined,
): CardPresetValues {
  const next: Record<string, CardPresetValue | undefined> = {
    ...values,
    [id]: value,
  };
  for (const param of preset.params)
    if (
      ("source" in param && param.source === id) ||
      (param.kind === "property" &&
        (param.event === id || next[param.event] === undefined))
    )
      next[param.id] = undefined;
  return next;
}

/** The questions a preset asks, in the order it declares them. */
export function CardPresetForm({
  preset,
  values,
  catalog,
  selection,
  locale,
  messages,
  propertyFields,
  onChange,
}: {
  readonly preset: Pick<CardPresetDefinition, "params">;
  readonly values: CardPresetValues;
  readonly catalog: SourceCatalog;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly propertyFields?: PropertyFields;
  readonly onChange: (values: CardPresetValues) => void;
}) {
  const copy = messages.customDashboards.presets;
  const labels: Readonly<Record<string, string | undefined>> = {
    ...copy.params,
    ...messages.customAnalyses.params,
  };
  if (!preset.params.length)
    return <p className="text-sm text-muted-foreground">{copy.noSettings}</p>;
  return (
    <Growing className="grid min-w-0 gap-4 sm:grid-cols-2">
      {preset.params.map((param) => {
        const label = labels[param.id] ?? param.id;
        const value = values[param.id];
        const set = (next: CardPresetValue | undefined) =>
          onChange(changePresetValue(preset, values, param.id, next));
        switch (param.kind) {
          case "source":
            return (
              <div
                key={param.id}
                className="grid min-w-0 content-start gap-3 sm:col-span-2"
              >
                <SourcePicker
                  label={label}
                  placeholder={copy.select}
                  source={value as DataSource | undefined}
                  accepts={(type) => param.accepts.includes(type)}
                  catalog={catalog}
                  locale={locale}
                  onChange={set}
                />
              </div>
            );
          case "choice":
            return (
              <Choice
                key={param.id}
                label={label}
                value={String(value ?? "")}
                placeholder={copy.select}
                options={presetChoiceValues(param, values).map((id) => ({
                  id,
                  label: choiceLabel(param.vocabulary, id, messages, locale),
                }))}
                onChange={set}
              />
            );
          case "number":
            return (
              <NumberField
                key={param.id}
                param={param}
                label={label}
                value={value}
                onChange={set}
              />
            );
          default:
            return (
              <ResourceField
                key={param.id}
                param={param}
                label={label}
                values={values}
                selection={selection}
                messages={messages}
                propertyFields={propertyFields}
                onChange={set}
              />
            );
        }
      })}
    </Growing>
  );
}

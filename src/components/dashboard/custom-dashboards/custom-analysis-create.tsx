import { useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import { useQueries, useQuery } from "@tanstack/react-query";

import {
  analysisHref,
  readCustomAnalysisDraft,
} from "@/lib/custom-dashboards/client/custom-analyses";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  ANALYSIS_PRESET_LIMITS,
  ANALYSIS_PRESETS,
  generateAnalysisFromEvents,
  instantiateAnalysisPreset,
  sampleAnalysisPreset,
} from "@/lib/custom-dashboards/presets/analyses";
import {
  getOfficialAnalysis,
  instantiateLocalizedOfficialAnalysis,
} from "@/lib/custom-dashboards/presets/official-analyses";
import type { CardPresetValues } from "@/lib/custom-dashboards/presets/types";
import { fetchEventTypeFields } from "@/lib/dashboard/client/data/events";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import Link, { useSearchParams } from "@/lib/router";

import { useCanvasCardSelection } from "./canvas-card";
import type { CanvasReadHost } from "./canvas-read-host";
import { CardPresetForm, presetResourceWindow } from "./card-preset-form";
import { CardPresetPreview, ScaledCard } from "./card-preset-preview";
import {
  type CustomAnalysisPageProps,
  useProjectCanvasCatalog,
} from "./custom-analysis-pages";
import { DashboardBody } from "./dashboard-page";
import { useShownPeriod } from "./use-saved-defaults";

const blank = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  cards: [],
  layout: { baseColumns: 6, items: [] },
});

type Draft = {
  id: string;
  name: string;
  description: string;
  config: DashboardConfigV2;
};

export function NewCustomAnalysisPage(props: CustomAnalysisPageProps) {
  const { site, team, viewer, canCreate, base, messages, locale } = props;
  const search = useSearchParams();
  const appliedDefaults = useRef<string | null>(null);
  const [openedPeriod] = useState(useShownPeriod());
  const [draft, setDraft] = useState<Draft | null>(null);
  const catalog = useProjectCanvasCatalog(site);
  const copyCatalog = useProjectCanvasCatalog(site, team);
  const host = useMemo<CanvasReadHost | null>(
    () =>
      draft && {
        cacheScope: ["project-draft", viewer, site.id, draft.id],
        read: (cardId, selection, options) =>
          readCustomAnalysisDraft(
            site.id,
            cardId,
            selection,
            options.draft ?? draft.config,
            options.signal,
          ),
      },
    [draft, site.id, viewer],
  );
  if (!canCreate)
    return (
      <>
        <PageHeading title={messages.customAnalyses.create} subtitle="" />
        <p>{messages.customAnalyses.forbidden}</p>
      </>
    );
  if (draft && host)
    return (
      <DashboardBody
        key={draft.id}
        dashboard={{
          ...draft,
          revision: "draft",
          teamId: null,
          visibility: "private",
          canEdit: true,
          canDelete: false,
          project: {
            siteId: site.id,
            host,
            catalog: copyCatalog,
            unsaved: { cancel: () => setDraft(null) },
          },
        }}
        catalog={catalog}
        userId={viewer}
        messages={messages}
        locale={locale}
        links={{
          home: base,
          dashboard: (id) =>
            analysisHref(base + "/" + encodeURIComponent(id), search),
        }}
        opening={null}
        openedPeriod={openedPeriod}
        appliedDefaults={appliedDefaults}
      />
    );
  return (
    <AnalysisDraftForm
      {...props}
      onApply={(next) => setDraft({ ...next, id: crypto.randomUUID() })}
    />
  );
}

function AnalysisDraftForm({
  site,
  viewer,
  base,
  messages,
  locale,
  onApply,
}: CustomAnalysisPageProps & { onApply: (draft: Omit<Draft, "id">) => void }) {
  const copy = messages.customAnalyses;
  const common = messages.customDashboards;
  const search = useSearchParams();
  const initialKey = search.get("event") ?? "";
  const official = getOfficialAnalysis(search.get("official") ?? "");
  const officialCopy = official
    ? messages.officialAnalyses.themes[official.id]
    : undefined;
  const [mode, setMode] = useState(
    official ? "official" : parseEventKey(initialKey) ? "generate" : "blank",
  );
  const [name, setName] = useState(
    officialCopy?.title ?? parseEventKey(initialKey)?.name ?? "",
  );
  const [eventKeys, setEventKeys] = useState<string[]>(
    parseEventKey(initialKey) ? [initialKey] : [],
  );
  const [presetId, setPresetId] = useState(ANALYSIS_PRESETS[0]!.id);
  const [values, setValues] = useState<CardPresetValues>({});
  const [eventSearch, setEventSearch] = useState("");
  const [presetSearch, setPresetSearch] = useState("");
  const preset = ANALYSIS_PRESETS.find((entry) => entry.id === presetId)!;
  const labels: Readonly<Record<string, string>> = copy.presetNames;
  const categories: Readonly<Record<string, string>> = copy.categories;
  const selectEvents =
    mode === "generate" || (mode === "preset" && preset.events.max > 0);
  const limit =
    mode === "preset" ? preset.events.max : ANALYSIS_PRESET_LIMITS.eventTargets;
  const catalog = useProjectCanvasCatalog(site);
  const selection = useCanvasCardSelection();
  const window = presetResourceWindow(selection);
  const range = [window.from, window.to, window.timeZone];
  const events = useQuery({
    queryKey: [
      "analysis-event-catalog",
      viewer,
      site.id,
      ...range,
      eventSearch.trim(),
    ],
    queryFn: ({ signal }) =>
      fetchEventTypesTab(site.id, window, undefined, {
        limit: 40,
        signal,
        search: eventSearch.trim(),
      }),
    enabled: selectEvents,
    staleTime: 60_000,
  });
  const fields = useQueries({
    queries: eventKeys.map((key) => ({
      queryKey: ["analysis-field-catalog", viewer, site.id, key, ...range],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        (
          await fetchEventTypeFields(
            site.id,
            window,
            parseEventKey(key)?.system ? key : parseEventKey(key)?.name,
            undefined,
            {
              limit: ANALYSIS_PRESET_LIMITS.fieldsPerEvent,
              signal,
              eventKey: key,
            },
          )
        ).data.items.map(({ path, events, valueType }) => ({
          path,
          events,
          valueType,
        })),
      enabled: mode === "generate",
      staleTime: 60_000,
    })),
  });
  const fieldAnswers = Object.fromEntries(
    eventKeys.map((key, index) => [key, fields[index]?.data ?? []]),
  );
  const ready =
    mode !== "generate" || fields.every((query) => !query.isFetching);
  const chosenValues = {
    ...values,
    source: { type: "site" as const, siteId: site.id },
    event: eventKeys[0],
  };
  const result =
    mode === "generate"
      ? generateAnalysisFromEvents({
          siteId: site.id,
          eventKeys,
          fieldsByEvent: fieldAnswers,
        })
      : mode === "preset"
        ? instantiateAnalysisPreset(presetId, {
            siteId: site.id,
            eventKeys: limit > 0 ? eventKeys : [],
            values: chosenValues,
          })
        : null;
  const sample = mode === "preset" ? sampleAnalysisPreset(presetId) : null;
  const sampleConfig = sample?.ok
    ? sample.config
    : mode === "generate" && result?.ok
      ? result.config
      : null;
  const config =
    mode === "official" && official
      ? () =>
          instantiateLocalizedOfficialAnalysis(
            { id: official.id, siteId: site.id, copy: true },
            messages,
          )
      : mode === "blank"
        ? () => blank
        : result?.ok
          ? () => result.config
          : null;
  const eventChoices = new Map(
    eventKeys.map((key) => [key, parseEventKey(key)?.name ?? key]),
  );
  for (const item of events.data?.items ?? []) {
    const key = item.eventKey ?? eventKey(item.label, false);
    eventChoices.set(key, eventDisplayLabel(item.label, item.kind));
  }
  const matchingPresets = ANALYSIS_PRESETS.filter(({ id, title }) =>
    (labels[id] ?? title)
      .toLowerCase()
      .includes(presetSearch.trim().toLowerCase()),
  );
  const update = (key: string) => {
    if (eventKeys.includes(key))
      setEventKeys(eventKeys.filter((item) => item !== key));
    else if (limit === 1) setEventKeys([key]);
    else if (eventKeys.length < limit) setEventKeys([...eventKeys, key]);
    setValues({});
  };

  return (
    <div className="space-y-5">
      <PageHeading title={copy.create} subtitle={officialCopy?.title ?? ""} />
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && config && ready)
            onApply({
              name: name.trim(),
              description: officialCopy?.description ?? "",
              config: config(),
            });
        }}
      >
        <div className="max-w-md space-y-2">
          <Label htmlFor="custom-analysis-name">{common.settings.name}</Label>
          <Input
            id="custom-analysis-name"
            value={name}
            maxLength={120}
            required
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        {!official && (
          <RadioGroup
            className="grid gap-2 sm:grid-cols-3"
            value={mode}
            onValueChange={(value) => {
              setMode(value);
              setValues({});
            }}
          >
            {(
              [
                ["blank", copy.blank],
                ["generate", copy.generate],
                ["preset", copy.preset],
              ] as const
            ).map(([id, label]) => (
              <Label key={id} className="flex min-h-11 gap-3 border p-3">
                <RadioGroupItem value={id} />
                {label}
              </Label>
            ))}
          </RadioGroup>
        )}
        {mode === "preset" && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{copy.selectPreset}</legend>
            <Input
              type="search"
              aria-label={copy.search}
              placeholder={copy.search}
              value={presetSearch}
              onChange={(event) => setPresetSearch(event.target.value)}
              className="max-w-sm"
            />
            <RadioGroup
              value={presetId}
              className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3"
              onValueChange={(id) => {
                setPresetId(id);
                setEventKeys([]);
                setValues({});
              }}
            >
              {matchingPresets.map(({ id, category, title }) => (
                <Label key={id} className="flex min-h-11 gap-3 border p-3">
                  <RadioGroupItem value={id} />
                  <span>
                    {labels[id] ?? title}
                    <small className="block text-xs text-muted-foreground">
                      {categories[category]}
                    </small>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          </fieldset>
        )}
        {selectEvents && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{copy.selectEvents}</legend>
            <Input
              type="search"
              aria-label={copy.selectEvents}
              placeholder={copy.search}
              value={eventSearch}
              onChange={(event) => setEventSearch(event.target.value)}
              className="max-w-sm"
            />
            <div className="grid max-h-44 gap-2 overflow-y-auto border p-3 sm:grid-cols-2 lg:grid-cols-3">
              {[...eventChoices].map(([key, label]) => (
                <Label key={key} className="flex min-w-0 gap-2">
                  <Checkbox
                    checked={eventKeys.includes(key)}
                    onCheckedChange={() => update(key)}
                    disabled={
                      limit > 1 &&
                      !eventKeys.includes(key) &&
                      eventKeys.length >= limit
                    }
                  />
                  <span className="truncate" title={label}>
                    {label}
                  </span>
                </Label>
              ))}
              {!eventChoices.size && (
                <p className="text-sm text-muted-foreground">
                  {events.isFetching
                    ? messages.common.loading
                    : common.presets.emptyEvents}
                </p>
              )}
            </div>
          </fieldset>
        )}
        {mode === "preset" && preset.params.length > 0 && (
          <CardPresetForm
            preset={preset}
            values={chosenValues}
            catalog={catalog}
            selection={selection}
            locale={locale}
            messages={messages}
            onChange={setValues}
          />
        )}
        {(mode === "generate" || mode === "preset") && !config && (
          <p className="text-sm text-muted-foreground">
            {copy.parametersRequired}
          </p>
        )}
        {result?.ok && result.omittedFields.length > 0 && (
          <p className="text-sm text-muted-foreground">{copy.omittedFields}</p>
        )}
        {sampleConfig && (
          <section aria-label={copy.sampleData} className="space-y-2">
            <h2 className="text-sm font-medium">{copy.sampleData}</h2>
            <div className="grid max-w-4xl gap-3 sm:grid-cols-3">
              {sampleConfig.layout.items.slice(0, 3).map(({ size, cardId }) => {
                const card = sampleConfig.cards.find(({ id }) => id === cardId);
                return (
                  card && (
                    <div key={cardId} className="border bg-card">
                      <ScaledCard size={size}>
                        <CardPresetPreview
                          card={card}
                          size={size}
                          name={name}
                          locale={locale}
                          messages={messages}
                        />
                      </ScaledCard>
                    </div>
                  )
                );
              })}
            </div>
          </section>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={!name.trim() || !config || !ready}>
            {copy.openDraft}
          </Button>
          <Button asChild variant="outline">
            <Link href={analysisHref(base, search)}>
              {common.actions.cancel}
            </Link>
          </Button>
        </div>
      </form>
    </div>
  );
}

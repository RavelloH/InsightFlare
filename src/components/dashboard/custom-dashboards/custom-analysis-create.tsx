import { useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  RiAddLine,
  RiArrowRightLine,
  RiBriefcaseLine,
  RiCloseLine,
  RiFileAddLine,
  RiHashtag,
  RiMagicLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { useHydrated } from "@/hooks/use-hydrated";
import {
  analysisHref,
  readCustomAnalysisCatalog,
  readCustomAnalysisDraft,
} from "@/lib/custom-dashboards/client/custom-analyses";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { withMetricCards } from "@/lib/custom-dashboards/editor/metric-cards";
import {
  ANALYSIS_PRESETS,
  instantiateAnalysisPreset,
  riskyNumericPath,
  sampleAnalysisPreset,
} from "@/lib/custom-dashboards/presets/analyses";
import {
  answerable,
  answerWith,
  type CountUnit,
  failureReason,
  type FieldAnswer,
  generateGuidedAnalysis,
  guessField,
  GUIDED_FIELDS,
  keptAnswer,
  needsSumScope,
  redundantFields,
  resolved,
  scopeFields,
  suggestedSplit,
  type SumScope,
  sumScopeResolved,
} from "@/lib/custom-dashboards/presets/guided";
import {
  getOfficialAnalysis,
  instantiateLocalizedOfficialAnalysis,
  officialAnalysisText,
} from "@/lib/custom-dashboards/presets/official-analyses";
import type { CardPresetValues } from "@/lib/custom-dashboards/presets/types";
import { fetchEventTypesTab } from "@/lib/dashboard/client/data/tabs";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { swapPageWithTransition } from "@/lib/page-transition";
import Link, { useSearchParams } from "@/lib/router";

import { useCanvasCardSelection } from "./canvas-card";
import { canvasHeaderIcon } from "./canvas-preset-glyph";
import type { CanvasReadHost } from "./canvas-read-host";
import { CardPresetForm, presetResourceWindow } from "./card-preset-form";
import {
  type CustomAnalysisPageProps,
  useProjectCanvasCatalog,
} from "./custom-analysis-pages";
import { DashboardBody } from "./dashboard-page";
import { GuidedEventFields, GuidedSumScope } from "./guided-event-fields";
import {
  type CompiledMetric,
  guidedFieldsQuery,
  MetricDialog,
} from "./metric-dialog";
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
  // The form stays mounted behind the draft, so going back keeps the answers.
  return (
    <>
      <div hidden={Boolean(draft)}>
        <AnalysisDraftForm
          {...props}
          onApply={(next) =>
            swapPageWithTransition(() =>
              setDraft({ ...next, id: crypto.randomUUID() }),
            )
          }
        />
      </div>
      {draft && host && (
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
              unsaved: {
                cancel: () => swapPageWithTransition(() => setDraft(null)),
              },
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
      )}
    </>
  );
}

const CHOICE =
  "flex cursor-pointer items-start gap-3 border p-3 transition-colors hover:bg-accent/40 has-data-[state=checked]:border-primary has-data-[state=checked]:bg-primary/5";

function AnalysisDraftForm({
  site,
  viewer,
  base,
  messages,
  locale,
  onApply,
}: CustomAnalysisPageProps & { onApply: (draft: Omit<Draft, "id">) => void }) {
  const hydrated = useHydrated();
  const copy = messages.customAnalyses;
  const common = messages.customDashboards;
  const search = useSearchParams();
  const initialKey = search.get("event") ?? "";
  const official = getOfficialAnalysis(search.get("official") ?? "");
  const officialCopy = official
    ? officialAnalysisText(messages, official.id)
    : undefined;
  const [mode, setMode] = useState(official ? "official" : "generate");
  const [name, setName] = useState(
    officialCopy?.title ?? parseEventKey(initialKey)?.name ?? "",
  );
  const [eventKeys, setEventKeys] = useState<string[]>(
    parseEventKey(initialKey) ? [initialKey] : [],
  );
  const [presetId, setPresetId] = useState(ANALYSIS_PRESETS[0]!.id);
  const [values, setValues] = useState<CardPresetValues>({});
  const [eventSearch, setEventSearch] = useState("");
  const [edited, setEdited] = useState<
    Record<string, Record<string, FieldAnswer>>
  >({});
  const [unit, setUnit] = useState<CountUnit>("event");
  // Unset follows the suggestion; empty is the owner's "no split".
  const [splitBy, setSplitBy] = useState<string>();
  const [sumScopes, setSumScopes] = useState<Record<string, SumScope>>({});
  const [fieldLimits, setFieldLimits] = useState<Record<string, number>>({});
  const [metrics, setMetrics] = useState<Record<string, CompiledMetric[]>>({});
  const [addingMetric, setAddingMetric] = useState(false);
  const [presetSearch, setPresetSearch] = useState("");
  const preset = ANALYSIS_PRESETS.find((entry) => entry.id === presetId)!;
  const labels: Readonly<Record<string, string>> = copy.presetNames;
  const categories: Readonly<Record<string, string>> = copy.categories;
  const cardTitles: Readonly<Record<string, string | undefined>> =
    copy.cardTitles;
  const names = {
    title: (id: string, fallback: string) => {
      const key =
        id === "mapped-category"
          ? presetId
          : id === "activity-over-time" && fallback.endsWith("by event")
            ? "activity-over-time-by-event"
            : id;
      const title = cardTitles[key];
      if (!title) return fallback;
      const suffix = [
        "numeric-summary",
        "numeric-distribution",
        "distinct-property",
        "boolean-rate",
        "amount-by-currency",
      ].includes(id);
      const separator = suffix ? fallback.lastIndexOf(" · ") : -1;
      return separator < 0
        ? title
        : fallback.slice(0, separator) + " · " + title;
    },
  };
  const selectEvents =
    mode === "generate" || (mode === "preset" && preset.events.max > 0);
  const limit = mode === "preset" ? preset.events.max : 1;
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
  const needsFields =
    mode === "preset" && preset.params.some(({ kind }) => kind === "property");
  const eventKeyChosen = mode === "generate" ? (eventKeys[0] ?? "") : "";
  const guidedFields = useQuery(
    guidedFieldsQuery(viewer, site.id, eventKeyChosen, window),
  );
  const fields = useQuery({
    queryKey: ["analysis-field-catalog", viewer, site.id, eventKeys, ...range],
    queryFn: ({ signal }) =>
      readCustomAnalysisCatalog(
        site.id,
        eventKeys,
        {
          ...window,
          from: Math.max(window.from, window.to - 30 * 86_400_000),
        },
        signal,
      ),
    enabled: needsFields && eventKeys.length > 0 && eventKeys.length <= limit,
    staleTime: 60_000,
  });
  const fieldAnswers = Object.fromEntries(
    fields.data?.map(({ entry, fields }) => [entry.eventKey, fields]) ?? [],
  );
  const listed = fieldLimits[eventKeyChosen] ?? GUIDED_FIELDS;
  const guided = guidedFields.data?.fields.slice(0, listed);
  const hidden = (guidedFields.data?.fields.length ?? 0) - listed;
  const context = guidedFields.data?.context;
  const answers: Record<string, FieldAnswer> = {};
  for (const field of guided ?? []) {
    if (!answerable(field)) continue;
    const guess = guessField(eventKeyChosen, field, guided!);
    const said = edited[eventKeyChosen]?.[field.path];
    answers[field.path] = said
      ? keptAnswer(field, said)
      : answerWith(guess.role, guess);
  }
  const asksScope = Boolean(guided && needsSumScope(guided, answers));
  const chosenScope = sumScopes[eventKeyChosen];
  // A scope on a field that no longer qualifies has to be answered again.
  const sumScope =
    chosenScope === "all" ||
    scopeFields(guided ?? [], answers).some(
      ({ path }) => path === chosenScope?.path,
    )
      ? chosenScope
      : undefined;
  const pending =
    Object.values(answers).filter((answer) => !resolved(answer)).length +
    Number(asksScope && !sumScopeResolved(sumScope));
  const redundant = redundantFields(guided ?? [], answers, context?.twins);
  const categoryPaths = Object.keys(answers).filter(
    (path) => answers[path]!.role === "category" && !redundant.has(path),
  );
  const split =
    splitBy ?? suggestedSplit(guided ?? [], answers, context?.twins);
  const units = (["event", "visitor", "session"] as const).filter(
    (id) => id === "event" || (context?.[`${id}s`] ?? "all") === "all",
  );
  const ready = !needsFields || !fields.isFetching;
  const chosenValues = {
    ...values,
    source: { type: "site" as const, siteId: site.id },
    event: eventKeys[0],
  };
  const fieldName = (path: string) => path.slice(1).replaceAll("/", " / ");
  const titled = (template: string) => (field: string) =>
    formatI18nTemplate(template, { field });
  const titles = copy.guided.titles;
  const result =
    mode === "generate"
      ? guided && !pending
        ? generateGuidedAnalysis({
            siteId: site.id,
            eventKey: eventKeyChosen,
            fields: guided,
            answers,
            unit,
            splitBy,
            context,
            sumScope: asksScope ? sumScope : undefined,
            titles: {
              activity: titles.activity,
              trend: titles.trend,
              page: titles.page,
              total: titled(titles.total),
              dailyTotal: titled(titles.dailyTotal),
              statistics: titled(titles.statistics),
              distribution: titled(titles.distribution),
              successRate: (field, values) =>
                formatI18nTemplate(titles.successRate, { field, values }),
              share: titled(titles.share),
              shareOf: titles.shareOf,
              matched: (values) =>
                formatI18nTemplate(titles.matched, { values }),
              base: titled(titles.base),
              shareBy: (title, group) =>
                formatI18nTemplate(titles.shareBy, { title, group }),
              overTime: titled(titles.overTime),
              byValue: titled(titles.byValue),
              distinct: titled(titles.distinct),
              averageBy: (field, group) =>
                formatI18nTemplate(titles.averageBy, { field, group }),
              totalBy: (field, group) =>
                formatI18nTemplate(titles.totalBy, { field, group }),
              dailyAverage: titled(titles.dailyAverage),
              scoped: (title, values) =>
                formatI18nTemplate(titles.scoped, { title, values }),
              rawValue: (title) =>
                formatI18nTemplate(titles.rawValue, { title }),
            },
          })
        : null
      : mode === "preset"
        ? instantiateAnalysisPreset(
            presetId,
            {
              siteId: site.id,
              eventKeys: limit > 0 ? eventKeys : [],
              values: chosenValues,
            },
            names,
          )
        : null;
  const sample =
    mode === "preset" ? sampleAnalysisPreset(presetId, names) : null;
  // The chosen events' own cards once they can be built, before that the outline.
  const added = mode === "generate" ? (metrics[eventKeyChosen] ?? []) : [];
  const built = result?.ok
    ? withMetricCards(site.id, result.config, added)
    : null;
  const sampleConfig = built ? built : sample?.ok ? sample.config : null;
  const config =
    mode === "official" && official
      ? () =>
          instantiateLocalizedOfficialAnalysis(
            { id: official.id, siteId: site.id, copy: true },
            messages,
          )
      : mode === "blank"
        ? () => blank
        : built
          ? () => built
          : null;
  const eventChoices = new Map(
    events.data?.items.map((item) => [
      item.eventKey ?? eventKey(item.label, false),
      eventDisplayLabel(item.label, item.kind),
    ]),
  );
  // Chosen events outside the search stay listed, after the catalog's order.
  for (const key of eventKeys)
    if (!eventChoices.has(key))
      eventChoices.set(key, parseEventKey(key)?.name ?? key);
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
    setSplitBy(undefined);
    // The name follows the event until it is written by hand.
    const previous = parseEventKey(eventKeys[0] ?? "")?.name ?? "";
    if (mode === "generate" && (!name.trim() || name === previous))
      setName(parseEventKey(key)?.name ?? key);
  };

  return (
    <div className="space-y-5">
      <PageHeading title={copy.create} subtitle={officialCopy?.title ?? ""} />
      <form
        className="space-y-6"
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
            disabled={!hydrated}
            required
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        {!official && (
          <fieldset>
            <legend className="mb-2 text-sm font-medium">
              {copy.startingPoint}
            </legend>
            <RadioGroup
              className="grid gap-3 sm:grid-cols-3"
              disabled={!hydrated}
              value={mode}
              onValueChange={(value) => {
                setMode(value);
                setValues({});
              }}
            >
              {(
                [
                  [
                    "generate",
                    copy.generate,
                    copy.generateDescription,
                    RiMagicLine,
                  ],
                  ["blank", copy.blank, copy.blankDescription, RiFileAddLine],
                  [
                    "preset",
                    copy.preset,
                    copy.presetDescription,
                    RiBriefcaseLine,
                  ],
                ] as const
              ).map(([id, label, description, Icon]) => (
                <Label key={id} className={CHOICE}>
                  <Icon
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="block">{label}</span>
                    <span className="block text-xs/relaxed font-normal text-muted-foreground">
                      {description}
                    </span>
                  </span>
                  <RadioGroupItem value={id} />
                </Label>
              ))}
            </RadioGroup>
          </fieldset>
        )}
        <AutoResizer className="mb-0!" duration={0.2}>
          <AutoTransition
            className="p-px"
            duration={0.15}
            initial={false}
            transitionKey={mode === "preset" ? "preset" : "other"}
          >
            {mode === "preset" && (
              <fieldset className="space-y-2 pb-6">
                <legend className="text-sm font-medium">
                  {copy.selectPreset}
                </legend>
                <Input
                  type="search"
                  aria-label={copy.searchPresets}
                  placeholder={copy.searchPresets}
                  value={presetSearch}
                  onChange={(event) => setPresetSearch(event.target.value)}
                  className="max-w-sm"
                />
                <AutoResizer duration={0.2}>
                  <AutoTransition
                    className="p-px"
                    duration={0.15}
                    initial={false}
                    transitionKey={matchingPresets.map(({ id }) => id).join()}
                  >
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
                        <Label key={id} className={CHOICE}>
                          <RadioGroupItem value={id} />
                          <span className="space-y-1">
                            {labels[id] ?? title}
                            <small className="block text-xs text-muted-foreground">
                              {categories[category]}
                            </small>
                          </span>
                        </Label>
                      ))}
                    </RadioGroup>
                  </AutoTransition>
                </AutoResizer>
              </fieldset>
            )}
          </AutoTransition>
        </AutoResizer>
        <AutoResizer className="mb-0!" duration={0.2}>
          <AutoTransition
            className="p-px"
            duration={0.15}
            initial={false}
            transitionKey={mode === "preset" ? presetId : mode}
          >
            {selectEvents && (
              <fieldset className="space-y-2 pb-6">
                <legend className="text-sm font-medium">
                  {copy.selectEvents}
                  {limit > 1 && (
                    <span className="ml-2 font-normal text-muted-foreground tabular-nums">
                      {eventKeys.length} / {limit}
                    </span>
                  )}
                </legend>
                <Input
                  type="search"
                  aria-label={copy.selectEvents}
                  placeholder={copy.searchEvents}
                  value={eventSearch}
                  onChange={(event) => setEventSearch(event.target.value)}
                  className="max-w-sm"
                />
                <div className="max-h-44 overflow-y-auto border">
                  <AutoResizer duration={0.2}>
                    <AutoTransition
                      className="grid gap-2 p-3 sm:grid-cols-2 lg:grid-cols-3"
                      duration={0.15}
                      initial={false}
                      transitionKey={
                        events.data?.items.map((item) => item.label).join() ??
                        (events.isFetching ? "loading" : "empty")
                      }
                    >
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
                    </AutoTransition>
                  </AutoResizer>
                </div>
              </fieldset>
            )}
            {mode === "preset" && preset.params.length > 0 && (
              <div className="pb-6">
                <CardPresetForm
                  preset={preset}
                  values={chosenValues}
                  catalog={catalog}
                  selection={selection}
                  locale={locale}
                  messages={messages}
                  propertyFields={(
                    fieldAnswers[eventKeys[0] ?? ""] ?? []
                  ).filter(
                    ({ path, valueType }) =>
                      valueType !== "number" || !riskyNumericPath(path),
                  )}
                  onChange={setValues}
                />
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
        {mode === "generate" && eventKeyChosen && (
          <AutoResizer className="mb-0!" duration={0.2}>
            <AutoTransition
              className="p-px pb-4"
              duration={0.15}
              initial={false}
              transitionKey={
                guided
                  ? eventKeyChosen
                  : guidedFields.isError
                    ? "error"
                    : "load"
              }
            >
              {guided ? (
                <section className="space-y-3">
                  <div className="space-y-1">
                    <h2 className="text-sm font-medium">{copy.guided.title}</h2>
                    <p className="text-xs text-muted-foreground">
                      {copy.guided.description}
                    </p>
                  </div>
                  <GuidedEventFields
                    eventKey={eventKeyChosen}
                    fields={guided}
                    answers={answers}
                    messages={messages}
                    onAnswer={(path, answer) =>
                      setEdited((current) => ({
                        ...current,
                        [eventKeyChosen]: {
                          ...current[eventKeyChosen],
                          [path]: answer,
                        },
                      }))
                    }
                  />
                  {(hidden > 0 || guidedFields.data!.open) && (
                    <div className="flex flex-wrap items-center gap-3">
                      <p
                        role="status"
                        className="text-xs text-muted-foreground"
                      >
                        {hidden > 0
                          ? formatI18nTemplate(
                              guidedFields.data!.open
                                ? copy.guided.moreFieldsOpen
                                : copy.guided.moreFields,
                              { count: hidden },
                            )
                          : copy.guided.fieldsBeyond}
                      </p>
                      {hidden > 0 && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setFieldLimits((current) => ({
                              ...current,
                              [eventKeyChosen]: listed + GUIDED_FIELDS,
                            }))
                          }
                        >
                          {copy.guided.loadFields}
                        </Button>
                      )}
                    </div>
                  )}
                  {asksScope && (
                    <GuidedSumScope
                      fields={guided}
                      answers={answers}
                      scope={sumScope}
                      messages={messages}
                      onChange={(scope) =>
                        setSumScopes((current) => ({
                          ...current,
                          [eventKeyChosen]: scope,
                        }))
                      }
                    />
                  )}
                  <div className="flex flex-wrap gap-x-6 gap-y-3">
                    <div className="space-y-2">
                      <Label>{copy.guided.unit}</Label>
                      <Select
                        value={units.includes(unit) ? unit : "event"}
                        onValueChange={(value) => setUnit(value as CountUnit)}
                      >
                        <SelectTrigger
                          className="w-48"
                          aria-label={copy.guided.unit}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {units.map((id) => (
                            <SelectItem key={id} value={id}>
                              {copy.guided.units[id]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {categoryPaths.length > 0 && (
                      <div className="space-y-2">
                        <Label>{copy.guided.split}</Label>
                        <Select
                          value={categoryPaths.includes(split) ? split : "none"}
                          onValueChange={(value) =>
                            setSplitBy(value === "none" ? "" : value)
                          }
                        >
                          <SelectTrigger
                            className="w-48"
                            aria-label={copy.guided.split}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">
                              {copy.guided.noSplit}
                            </SelectItem>
                            {categoryPaths.map((path) => (
                              <SelectItem key={path} value={path}>
                                {fieldName(path)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    {added.length > 0 && (
                      <ul className="space-y-1" aria-label={copy.metric.added}>
                        {added.map((card) => (
                          <li
                            key={card.id}
                            className="flex items-center gap-2 border px-3 py-1 text-sm"
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {card.title}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={formatI18nTemplate(
                                copy.metric.remove,
                                { title: card.title },
                              )}
                              onClick={() =>
                                setMetrics((current) => ({
                                  ...current,
                                  [eventKeyChosen]: added.filter(
                                    ({ id }) => id !== card.id,
                                  ),
                                }))
                              }
                            >
                              <RiCloseLine />
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setAddingMetric(true)}
                    >
                      <RiAddLine data-icon="inline-start" />
                      {copy.metric.add}
                    </Button>
                  </div>
                </section>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <p role="status" className="text-sm text-muted-foreground">
                    {guidedFields.isError
                      ? copy.catalog.unavailable
                      : messages.common.loading}
                  </p>
                  {guidedFields.isError && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={guidedFields.isFetching}
                      onClick={() => void guidedFields.refetch()}
                    >
                      {messages.customDashboards.presets.retry}
                    </Button>
                  )}
                </div>
              )}
            </AutoTransition>
          </AutoResizer>
        )}
        <AutoResizer className="mb-0!" duration={0.2}>
          <AutoTransition
            className="p-px"
            duration={0.15}
            initial={false}
            transitionKey={[
              mode,
              Boolean(config),
              sampleConfig?.cards.map((card) => card.title).join(),
            ].join(":")}
          >
            <div className="space-y-6 pb-6 empty:pb-0">
              {(mode === "preset" ||
                (mode === "generate" && !eventKeyChosen)) &&
                !config && (
                  <p className="text-sm text-muted-foreground">
                    {copy.parametersRequired}
                  </p>
                )}
              {needsFields && eventKeys.length > 0 && fields.isError && (
                <p role="status" className="text-sm text-muted-foreground">
                  {copy.catalog.unavailable}
                </p>
              )}
              {needsFields &&
                fields.data?.map(({ entry }) =>
                  entry.status !== "available" || entry.truncated ? (
                    <p
                      key={entry.eventKey}
                      className="text-sm text-muted-foreground"
                    >
                      {eventChoices.get(entry.eventKey) ?? entry.eventKey} ·{" "}
                      {
                        copy.catalog[
                          entry.status === "available"
                            ? "truncated"
                            : entry.status
                        ]
                      }
                    </p>
                  ) : null,
                )}
              {sampleConfig && (
                <section aria-label={copy.plannedCards} className="space-y-2">
                  <h2 className="text-sm font-medium">
                    {copy.plannedCards} ({sampleConfig.cards.length})
                  </h2>
                  <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {sampleConfig.cards.map((card) => {
                      const Glyph = canvasHeaderIcon(card) ?? RiHashtag;
                      return (
                        <li
                          key={card.id}
                          className="flex items-center gap-2 border border-dashed px-3 py-2 text-sm"
                        >
                          <Glyph
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span className="min-w-0 truncate" title={card.title}>
                            {card.title}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </div>
          </AutoTransition>
        </AutoResizer>
        <div className="flex items-center justify-end gap-2 border-t pt-4">
          {mode === "generate" && pending > 0 && (
            <p role="status" className="mr-auto text-xs text-muted-foreground">
              {formatI18nTemplate(copy.guided.remaining, { count: pending })}
            </p>
          )}
          {mode === "generate" && result && !result.ok && (
            <p role="alert" className="mr-auto text-xs text-destructive">
              {copy.guided.failures[failureReason(result.issues)]}
            </p>
          )}
          <Button asChild variant="outline">
            <Link href={analysisHref(base, search)}>
              {common.actions.cancel}
            </Link>
          </Button>
          <Button type="submit" disabled={!name.trim() || !config || !ready}>
            {copy.openDraft}
            <RiArrowRightLine data-icon="inline-end" />
          </Button>
        </div>
      </form>
      <MetricDialog
        key={eventKeyChosen}
        open={addingMetric}
        onOpenChange={setAddingMetric}
        viewer={viewer}
        siteId={site.id}
        event={eventKeyChosen}
        selection={selection}
        locale={locale}
        messages={messages}
        onAdd={(card) =>
          setMetrics((current) => ({
            ...current,
            [eventKeyChosen]: [...added, card],
          }))
        }
      />
    </div>
  );
}

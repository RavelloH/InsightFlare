import type { AnswerCard } from "@/lib/ai/conversations";
import type { ColumnRef, TypedDataset } from "@/lib/analytics/dataset";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { VisualIssue } from "@/lib/custom-dashboards/contract/visualization-v2";
import { visualizationDatasets } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { VISIT_GROUP_FILTERS } from "@/lib/custom-dashboards/query/canvas-filter-pushdown";
import { buildCanvasViewModel } from "@/lib/custom-dashboards/query/canvas-view-model";
import { mergeCanvasFixed } from "@/lib/custom-dashboards/server/canvas-fixed";
import {
  principalCanvasExploreExecutor,
  principalCanvasFixedExecutor,
  principalCanvasScopedExploreResolver,
} from "@/lib/custom-dashboards/server/canvas-principal";
import {
  type CanvasCardRead,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";

import { agentPrincipal, type AgentSite } from "./access";
import { buildCard, type BuiltCard } from "./card-build";
import {
  type CardInterval,
  type CardLookup,
  isObject,
  type Json,
  listOf,
  refuse,
} from "./card-query";
import { drawsResults, readResults } from "./card-results";
import type { CliPage, CliResults } from "./cli";
import { canReuse, compareTables } from "./cli";
import { filterErrorHelp } from "./cli-help";
import { round } from "./cli-read";
import { assertShared, usesDetails } from "./details";
import { createLookup, withSystemEvents } from "./lookup";
import {
  type EventProperty,
  findProperty,
  refuseIdentifiers,
  SYSTEM_PROPERTIES,
} from "./properties";
import { type CliRange, CliUsageError, Ranges } from "./ranges";
import { type CliTable, type CliValue, inSeconds, printResult } from "./table";

export const MAX_CARDS = 6;
const MAX_CARD_ROWS = 12;
/** A row of a Durable Object holds 2 MB. */
const MAX_CARD_CHARS = 400_000;
const CARD_ID = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export interface CardInput {
  env: Env;
  userId: string;
  /** What the user may read at this moment. */
  sites: readonly AgentSite[];
  /** Whether an administrator shares event properties, regions and cities. */
  details: boolean;
  page: CliPage;
  timeZone: string;
  now: number;
  signal: AbortSignal;
  results: CliResults;
  save: (card: AnswerCard) => void;
}

/** A dataset as a table, like the results of commands. */
function tableOf(
  { columns, rows }: Pick<TypedDataset, "columns" | "rows">,
  interval: CardInterval,
  ranges: Ranges,
  sites: readonly AgentSite[],
): CliTable {
  const shown = columns.filter(
    ({ id, semanticType }) =>
      semanticType !== "display-label" && id !== "canvas-other",
  );
  return {
    columns: shown.map(({ id, role, additivity, unit }) => ({
      name: id,
      key: role === "dimension",
      add: additivity === "additive",
      ...(role === "measure" &&
        (unit === "ratio" || (unit === "ms" && !inSeconds(id))) && { unit }),
    })),
    rows: rows.map(({ values }) =>
      shown.map(({ id, type, unit }): CliValue => {
        const cell = values[id];
        if (cell?.kind !== "value") return null;
        const { value } = cell;
        if (typeof value === "object")
          return `${round(value.lower)}..${round(value.upper)}`;
        if (typeof value === "boolean") return String(value);
        // An empty name is a visit without a source, a campaign and so on.
        if (typeof value === "string")
          return (
            sites.find((site) => site.id === value)?.name ?? (value || '""')
          );
        // What was read from seconds is kept in seconds.
        if (unit === "ms" && inSeconds(id)) return round(value / 1000);
        return type === "instant"
          ? interval === "hour"
            ? ranges.hourOf(value)
            : ranges.dayOf(value)
          : Math.abs(value) < 0.01
            ? Number(value.toPrecision(3))
            : round(value);
      }),
    ),
  };
}

const issueText = ({ code, suggestion }: VisualIssue) =>
  code === "FIELD_TYPE" && suggestion.includes("partition")
    ? "Its parts have to add up to a whole: use views or events, for all the groups. Sessions and visitors do so only as traffic.sessions or traffic.visitors by one group. Or compare them, e.g. with category-bar or a table."
    : suggestion;

/** What to change when the data cannot be read. */
const READ_PROBLEMS: Readonly<Record<string, string>> = {
  "query-cost-exceeded":
    "It is too much to read: at most 1000 rows by time and group, and 90 days. Use week or month, a shorter range or a filter, or a report such as traffic.views by day for a longer time.",
  "range-not-supported":
    "The range is too long for this interval. Use day, week or month, or a shorter range.",
  query_budget_exceeded:
    "There are too many rows. Use a longer interval, a shorter range or fewer groups.",
  dataset_budget_exceeded:
    "There are too many rows. Use a longer interval, a shorter range or fewer groups.",
  heatmap_range_too_long: "Hours of the week take a range of at most 31 days.",
  retention_range_too_long: "Retention takes a range of at most 90 days.",
  performance_interval_not_supported: "Speed is read by day.",
  temporarily_unavailable:
    "The database is busy. Try the same once more, or answer with what you have.",
  data_unavailable: "Try the same once more, or answer with what you have.",
  "capability-denied": "The user cannot read this.",
};

/** Fields whose filter finds exactly the rows of a group. Where a visit came
 * from is filtered by its session, so only sessions can be narrowed by it. */
const GROUP_FILTERS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  visit: VISIT_GROUP_FILTERS,
  session: {
    entryPage: "session.entryPath",
    exitPage: "session.exitPath",
    referrerHost: "referrer.domain",
    utmSource: "utm.source",
    utmMedium: "utm.medium",
    utmCampaign: "utm.campaign",
  },
};

const siteIdsOf = (source: DataSource, sites: readonly AgentSite[]) =>
  source.type === "site"
    ? [source.siteId]
    : source.type === "sites"
      ? [...source.siteIds]
      : sites.filter((s) => s.teamId === source.teamId).map(({ id }) => id);

/** Builds, checks and reads the cards that an answer can show. */
export function createCards(input: CardInput) {
  const { env, userId, sites, details, page, now, signal, results } = input;
  const ranges = new Ranges(now, input.timeZone);
  const principalOfTeam = (teamId: string) =>
    agentPrincipal(userId, teamId, sites, details);
  const eventProperties = new Map<string, Promise<EventProperty[]>>();
  const { siteOf, readDefinitions, checkEventNames } = createLookup(
    env,
    sites,
    page.siteId,
  );

  const sourceOf = (wanted: unknown): DataSource => {
    if (wanted !== "all" && !Array.isArray(wanted))
      return {
        type: "site",
        siteId: siteOf(wanted === undefined ? undefined : String(wanted)).id,
      };
    const chosen =
      wanted === "all"
        ? sites.filter(
            ({ teamId }) =>
              teamId === sites.find(({ id }) => id === page.siteId)?.teamId ||
              !page.siteId,
          )
        : [...new Set(wanted.map((name) => siteOf(String(name))))];
    const teams = new Set(chosen.map(({ teamId }) => teamId));
    if (teams.size > 1)
      refuse(
        "One card reads the sites of one team. Name sites of one team, or make a card for each.",
      );
    const [first] = chosen;
    if (!first) return refuse("There is no site to read.");
    if (chosen.length === 1) return { type: "site", siteId: first.id };
    return wanted === "all"
      ? { type: "team", teamId: first.teamId }
      : { type: "sites", siteIds: chosen.map(({ id }) => id) };
  };
  const lookup: CardLookup = {
    details,
    source: sourceOf,
    async definition(kind, name, source) {
      if (source.type !== "site")
        return refuse(`A ${kind} belongs to one site.`);
      const all = (await readDefinitions(source.siteId)).filter(
        (item) => item.kind === kind,
      );
      const found = all.find((item) => item.name === name || item.id === name);
      return (
        found?.id ??
        refuse(
          `There is no ${kind} "${name}". Saved: ${all.map((item) => `"${item.name}"`).join(", ") || "none"}.${
            kind === "goal"
              ? ' For the share of sessions with an event: data {"id":"done","from":"events","by":"day","measures":["sessions"],"event":"NAME"} and {"id":"all","from":"visits","by":"day","measures":["sessions"]}, steps {"join":"all","on":"day"} and {"formula":"sessions / all_sessions","as":"rate"}.'
              : ""
          }`,
        )
      );
    },
    async filter(text, source) {
      if (text === undefined) {
        // The filter of a page is about its own site.
        return source.type === "site" && source.siteId === page.siteId
          ? (page.filter ?? "")
          : "";
      }
      if (text === "none" || text === "") return "";
      if (typeof text !== "string")
        return refuse(`A filter is a text.\n${filterErrorHelp(details)}`);
      assertShared(details, usesDetails(text));
      const filter = withSystemEvents(text);
      if (source.type === "site") await checkEventNames(source.siteId, filter);
      return filter;
    },
    range: (text) => {
      const { from, to } = ranges.read(text);
      return { from, to };
    },
    async event(name, source) {
      const key = name.startsWith("@") ? `system:${name}` : `custom:${name}`;
      if (source.type === "site")
        await checkEventNames(
          source.siteId,
          `event.key eq ${JSON.stringify(key)}`,
        );
      return key;
    },
    async property(name, event, source, wanted) {
      if (source.type !== "site")
        return refuse("Properties of events are read for one site.");
      const { teamId } = sites.find(({ id }) => id === source.siteId)!;
      const { from, to } =
        typeof wanted === "string"
          ? ranges.read(wanted)
          : ranges.ofPage(page.from, page.to);
      const key = [source.siteId, event, from, to].join(" ");
      const known =
        eventProperties.get(key) ??
        (event.startsWith("@")
          ? Promise.resolve([...SYSTEM_PROPERTIES])
          : toolsFor(
              env,
              principalOfTeam(teamId),
              signal,
              now,
            )("query", {
              type: "events",
              view: "fields",
              subject: { type: "site", id: source.siteId },
              timeRange: {
                kind: "absolute",
                from: new Date(from).toISOString(),
                to: new Date(to).toISOString(),
                timeZone: input.timeZone,
              },
              params: { eventName: event, limit: 100 },
            }).then(
              (result) =>
                (result as { data: { items: EventProperty[] } }).data.items,
            ));
      eventProperties.set(key, known);
      const { path, valueType } = findProperty(name, event, await known);
      return { kind: "property", path, valueType };
    },
  };

  const principalOf = (siteId: string) => {
    const teamId = sites.find(({ id }) => id === siteId)?.teamId;
    return teamId === undefined ? null : principalOfTeam(teamId);
  };
  const executeFixed = principalCanvasFixedExecutor(
    env,
    async ({ type, id }) =>
      type === "site" ? principalOf(id) : principalOfTeam(id),
    now,
  );
  const executeExplore = principalCanvasExploreExecutor(
    env,
    async (siteId) => principalOf(siteId),
    now,
  );
  const resolveScopedExplore = principalCanvasScopedExploreResolver(
    env,
    async (source) =>
      source.type === "team"
        ? principalOfTeam(source.teamId)
        : principalOf(source.siteIds[0]!),
    now,
  );
  const readable = (source: DataSource) => {
    const ids = siteIdsOf(source, sites);
    return ids.length > 0 && ids.every((id) => principalOf(id));
  };

  const read = ({ card, size, interval }: BuiltCard, range: CliRange) =>
    readCanvasCardData(
      {
        defaults: {
          range: { preset: "30d" },
          filterDsl: "",
          scopePreference: "auto",
          comparison: { mode: "off" },
        },
        layout: {
          baseColumns: 6,
          items: [{ cardId: card.id, size }],
          overrides: {},
        },
      },
      card,
      {
        nowMs: now,
        privateDashboard: true,
        visibleOnly: true,
        interval,
        timeRange: {
          kind: "absolute",
          from: new Date(range.from).toISOString(),
          to: new Date(range.to).toISOString(),
          timeZone: input.timeZone,
        },
        signal,
        authorize: async (intent) => {
          const source: DataSource =
            intent.kind === "explore"
              ? { type: "site", siteId: intent.siteId }
              : intent.input.subject.type === "site"
                ? { type: "site", siteId: intent.input.subject.id }
                : { type: "team", teamId: intent.input.subject.id };
          return readable(source) ? [userId, "conversation", source] : null;
        },
        executeFixed,
        mergeFixed: mergeCanvasFixed("api-v1", signal),
        executeExplore,
        resolveScopedExplore: async (source) =>
          readable(source) ? resolveScopedExplore(source) : null,
      },
    );

  /**
   * The same card for its largest groups only, when all of them by time are too
   * many to read. Null when that is not what it is about.
   */
  const largestOnly = async (
    built: BuiltCard,
    range: CliRange,
  ): Promise<BuiltCard | null> => {
    const { card } = built;
    const step = card.transforms.find(({ kind }) => kind === "seriesSplit");
    const query = card.queries.find(({ id }) => id === step?.inputs[0]);
    if (
      step?.kind !== "seriesSplit" ||
      query?.kind !== "explore" ||
      query.source.type !== "site" ||
      "capability" in query.definition
    )
      return null;
    const { siteId } = query.source;
    const { source, dimensions = [], measures } = query.definition;
    const { seriesField, weightField, limit, other } = step.params;
    const group = dimensions.find(({ id }) => id === seriesField);
    const weight = measures.find(({ id }) => id === weightField);
    const field =
      group &&
      "field" in group.field &&
      GROUP_FILTERS[source]?.[group.field.field];
    if (
      !field ||
      !weight ||
      // A bounce is a matter of the whole session, not of the rows kept.
      measures.some(
        (measure) =>
          "metric" in measure && /^bounce/.test(String(measure.metric)),
      )
    )
      return null;
    const { filterDsl, range: own } = query.context;
    const time = own && "from" in own ? own : range;
    const ask = async (
      type: string,
      view: string | undefined,
      params: object,
    ) =>
      (
        (await toolsFor(
          env,
          principalOfTeam(sites.find(({ id }) => id === siteId)!.teamId),
          signal,
          now,
        )("query", {
          type,
          ...(view && { view }),
          subject: { type: "site", id: siteId },
          timeRange: {
            kind: "absolute",
            from: new Date(Number(time.from)).toISOString(),
            to: new Date(Number(time.to)).toISOString(),
            timeZone: input.timeZone,
          },
          ...(filterDsl && {
            filter: { type: "dsl", expression: filterDsl },
          }),
          params,
        })) as { data: Record<string, unknown[]> | null }
      ).data;
    // Pages can be more than the rows that are read at once.
    const byPage =
      field === "page.path" && "metric" in weight && weight.metric === "views";
    const names = byPage
      ? (
          (await ask("traffic", "pages", { limit: limit + 1 }))?.items as
            Array<{ pathname: string }> | undefined
        )?.map(({ pathname }) => pathname)
      : (
          (
            await ask("explore", undefined, {
              source,
              dimensions: [group],
              measures: [weight],
              sort: { id: weight.id, direction: "desc" },
              page: { limit: limit + 1 },
            })
          )?.rows as
            | Array<{ dimensions: Record<string, { value: unknown }> }>
            | undefined
        )?.map(({ dimensions }) => dimensions[group.id]?.value);
    // A filter cannot select the group without a name, such as direct visits.
    const named = names
      ?.filter(
        (name): name is string => typeof name === "string" && name !== "",
      )
      .slice(0, limit);
    if (!named?.length) return null;
    const unnamed =
      names!.slice(0, limit).includes("") ||
      names!.slice(0, limit).includes(null);
    const condition = `${field} in ${JSON.stringify(named)}`;
    return {
      ...built,
      notes: [
        ...built.notes,
        `There are too many groups to read all of them by time, so only the ${named.length} largest were read${other === "off" ? "" : ", without the rest"}. On a dashboard the card keeps to these.`,
        ...(unnamed
          ? [
              `Those without a ${seriesField}, such as direct visits, are not in it.`,
            ]
          : []),
      ],
      card: {
        ...card,
        queries: card.queries.map((item) =>
          step.inputs.includes(item.id)
            ? {
                ...item,
                context: {
                  ...item.context,
                  filterDsl: filterDsl
                    ? `(${filterDsl}) and ${condition}`
                    : condition,
                },
              }
            : item,
        ) as BuiltCard["card"]["queries"],
        transforms: card.transforms.map((item) =>
          item === step
            ? { ...step, params: { ...step.params, other: "off" as const } }
            : item,
        ),
      },
    };
  };

  /** What the chart is drawn from, as results that run_js can read. */
  const describe = (
    { card, interval }: BuiltCard,
    data: Pick<CanvasCardRead, "datasets" | "referenceDatasets">,
    range: CliRange,
    siteIds: string[],
  ): string[] => {
    const visual = card.visualization as {
      bindings?: Record<string, ColumnRef[]>;
    };
    const used = [...visualizationDatasets(visual.bindings)];
    return data.datasets
      .filter(({ id }) => used.includes(id))
      .map((dataset) => {
        const before = data.referenceDatasets.find(
          ({ id }) => id === dataset.id,
        );
        // One of several results can be about another time than the card.
        const { window } = dataset.metadata;
        const own =
          card.queries.length === 0 && window
            ? ranges.make(window.fromMs, window.toMs)
            : range;
        const now = tableOf(dataset, interval, ranges, sites);
        // Most hours of a week have little to say.
        if (dataset.columns.some((x) => x.semanticType === "day-of-week"))
          now.rows.sort((a, b) => Number(b[2]) - Number(a[2]));
        const series = dataset.columns.some(({ type }) => type === "instant");
        const inMs = dataset.columns
          .filter(
            ({ id, unit, type }) =>
              unit === "ms" && type !== "instant" && !inSeconds(id),
          )
          .map(({ id }) => id);
        const table = before
          ? compareTables(now, tableOf(before, interval, ranges, sites), {
              series,
              cut: false,
              sort: false,
            })
          : now;
        const result = {
          ...table,
          title: `card ${card.id}${used.length > 1 ? `, ${dataset.id}` : ""}`,
          head: [
            sites
              .filter(({ id }) => siteIds.includes(id))
              .map(({ name }) => name)
              .slice(0, 5)
              .join(", "),
            own.label +
              (before
                ? `, compared with ${ranges.timeOf(2 * range.from - range.to)}..${ranges.timeOf(range.from)}`
                : ""),
          ].join(" | "),
          range: { from: own.from, to: own.to },
          siteIds,
          more: Boolean(dataset.metadata.truncated),
          notes: inMs.length
            ? [`${inMs.join(", ")}: in ms, 60000 is a minute.`]
            : [],
          meta: {
            version: 1 as const,
            nature:
              dataset.metadata.provenance === "derived"
                ? ("derived" as const)
                : ("observed" as const),
            precision: dataset.metadata.precision,
            timeZone: ranges.timeZone,
            readAt: input.now,
          },
        };
        return printResult(results.add(result), result, 1, MAX_CARD_ROWS);
      });
  };

  async function make(entry: unknown, id: string): Promise<string> {
    if (!CARD_ID.test(id))
      refuse('A card needs an "id" of letters and digits, e.g. "trend".');
    const spec = entry as Json;
    if (drawsResults(spec)) return draw(spec, id);
    let built = await buildCard(spec, lookup);
    built.card = { ...built.card, id };
    const range =
      typeof spec.range === "string"
        ? ranges.read(spec.range)
        : ranges.ofPage(page.from, page.to);
    let data = await read(built, range);
    const tooMuch =
      data.queries.some(
        (query) =>
          query.status === "error" && query.code === "query-cost-exceeded",
      ) ||
      data.transformIssues.some(
        ({ issue }) => issue.code === "incomplete_data",
      );
    if (tooMuch) {
      const fewer = await largestOnly(built, range).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      });
      if (fewer) {
        built = fewer;
        data = await read(built, range);
      }
    }
    const unread = data.queries.flatMap((query) =>
      query.status === "error"
        ? [
            READ_PROBLEMS[query.code] ??
              `${query.queryId}: ${query.code}${query.path ? ` (${query.path})` : ""}`,
          ]
        : [],
    );
    if (
      unread.length > 0 &&
      tooMuch &&
      !built.card.transforms.some(({ kind }) => kind === "seriesSplit")
    )
      unread.push('For many groups by time add the step {"top":5}.');
    if (
      unread.length > 0 &&
      tooMuch &&
      built.card.queries.some(
        (query) =>
          query.kind === "explore" &&
          query.definition.source === "visit" &&
          query.definition.dimensions?.some(
            ({ field }) =>
              "field" in field && /^(?:referrerHost|utm)/.test(field.field),
          ),
      )
    )
      unread.push(
        'For sources and campaigns use "from":"sessions" with "measures":["sessions"].',
      );
    // Steps over data that is not there fail as well, which says nothing new.
    const problems = [
      ...unread,
      ...(unread.length > 0 ? [] : data.transformIssues).map(({ issue }) =>
        issue.code === "incomplete_data" && /complete table/.test(issue.message)
          ? "There are too many groups for this step: use a longer interval, a shorter range, or a filter"
          : issue.message,
      ),
    ];
    if (data.status === "unavailable" || problems.length > 0)
      refuse(`Its data cannot be read. ${[...new Set(problems)].join("; ")}`);
    const byProperty = new Set(
      built.card.queries.flatMap((query) =>
        query.kind === "explore"
          ? query.definition.dimensions.flatMap(({ id: field, field: of }) =>
              of.kind === "property" ? [field] : [],
            )
          : [],
      ),
    );
    for (const { columns, rows } of data.datasets) {
      const group = columns.find((column) => byProperty.has(column.id));
      if (group && columns.some((column) => column.id === "events"))
        refuseIdentifiers(
          group.id,
          rows.map(({ values }) => {
            const cell = values.events;
            return cell?.kind === "value" ? Number(cell.value) : 0;
          }),
        );
    }
    const siteIds = [
      ...new Set(
        built.card.queries.flatMap(({ source }) => siteIdsOf(source, sites)),
      ),
    ];
    const others = sites.filter(({ id }) => !siteIds.includes(id));
    if (
      built.card.queries.some(({ source }) => source.type === "team") &&
      others.length > 0
    )
      built.notes.push(
        `Sites of other teams are not in it: ${others.map(({ name }) => name).join(", ")}.`,
      );
    return keep(built, data, range, siteIds);
  }

  /** Checks that it can be drawn, and saves it for the answer. */
  function keep(
    built: BuiltCard,
    data: Pick<CanvasCardRead, "datasets" | "referenceDatasets">,
    range: CliRange,
    siteIds: string[],
  ): string {
    const { id } = built.card;
    // Some charts only show whether they can be drawn once the data is there.
    const { issues } = buildCanvasViewModel(
      built.card.visualization,
      data.datasets,
      data.referenceDatasets,
      built.size,
    );
    if (issues.length > 0 && data.datasets.some(({ rows }) => rows.length > 0))
      refuse(
        `It cannot be drawn. ${[...new Set(issues.map(issueText))].join(" ")}`,
      );
    const used = visualizationDatasets(
      (built.card.visualization as { bindings?: Record<string, ColumnRef[]> })
        .bindings,
    );
    const saved: AnswerCard = {
      id,
      card: built.card,
      size: built.size,
      window: {
        from: range.from,
        to: range.to,
        timeZone: input.timeZone,
        interval: built.interval,
      },
      sites: sites
        .filter((site) => siteIds.includes(site.id))
        .map((site) => ({ id: site.id, name: site.name })),
      datasets: data.datasets.filter((dataset) => used.has(dataset.id)),
      reference: data.referenceDatasets.filter(({ id }) => used.has(id)),
    };
    if (JSON.stringify(saved).length > MAX_CARD_CHARS)
      refuse(
        "It has too much data to show. Use a shorter range or fewer groups.",
      );
    input.save(saved);
    return [
      `Card ${id} is ready. Show it with [[card:${id}]].`,
      ...built.notes,
      ...describe(built, data, range, siteIds),
    ].join("\n");
  }

  /** A card of what was read or calculated before. */
  async function draw(spec: Json, id: string): Promise<string> {
    const found = readResults(
      spec,
      (name) => {
        const result = results.get(name);
        return result && canReuse(result, sites)
          ? result
          : refuse(
              `There is no result "${name}". Results: ${results.ids().join(", ") || "none"}.`,
            );
      },
      ranges,
    );
    const siteIds = [...new Set(found.flatMap(({ result }) => result.siteIds))];
    if (spec.site !== undefined) {
      const chosen = siteIdsOf(sourceOf(spec.site), sites);
      if (
        chosen.length !== siteIds.length ||
        chosen.some((x) => !siteIds.includes(x))
      )
        refuse("The result is of other sites. Read it for these with cli.");
    }
    const range = ranges.make(
      Math.min(...found.map(({ range: { from } }) => from)),
      Math.max(...found.map(({ range: { to } }) => to)),
    );
    const built = await buildCard(spec, lookup, found);
    built.card = { ...built.card, id };
    built.notes.push(
      "It shows what was read just now and cannot be put on a dashboard.",
    );
    return keep(
      built,
      { datasets: built.datasets!, referenceDatasets: [] },
      range,
      siteIds,
    );
  }

  return {
    /** Makes some of the cards. `next` is the one to go on with. */
    async exec(
      cards: unknown,
      { from = 0, count = MAX_CARDS } = {},
    ): Promise<{ text: string; failed: boolean; next?: number }> {
      const list = listOf(cards).filter(isObject);
      if (list.length === 0)
        return { text: 'Error: "cards" is a list of cards.', failed: true };
      const end = Math.min(list.length, MAX_CARDS);
      const to = Math.min(from + count, end);
      // Only when there is nothing to show for it.
      let failed = true;
      const texts: string[] = [];
      for (const entry of list.slice(from, to)) {
        const id = typeof entry.id === "string" ? entry.id : "";
        try {
          texts.push(await make(entry, id));
          failed = false;
        } catch (error) {
          if (signal.aborted || !(error instanceof CliUsageError)) throw error;
          texts.push(`Error: card ${id || "?"} was not made. ${error.message}`);
        }
      }
      if (to < end) return { text: texts.join("\n\n"), failed, next: to };
      if (list.length > MAX_CARDS)
        texts.push(`Only the first ${MAX_CARDS} cards were made.`);
      return { text: texts.join("\n\n"), failed };
    },
  };
}

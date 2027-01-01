import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import { mcpErrorCode } from "@/lib/mcp/errors";

import {
  ATTRIBUTION_BY,
  type CommandName,
  DIMENSIONS,
  ENTRY_FIELDS,
  EVENT_FIELDS,
  FILTERED,
  JOURNEY_BY,
  MAX_FILTERED_VALUES,
  REVENUE_BY,
  SESSION_FIELDS,
  SPEED_METRICS,
  trafficBy,
} from "./cli-help";
import {
  isAboutWhole,
  NOT_SHARED,
  PLACES,
  sharedCondition,
  WHOLE_CONDITION,
} from "./details";
import {
  type EventProperty,
  findProperty,
  isPropertyName,
  propertyName,
  refuseIdentifiers,
  SYSTEM_PROPERTIES,
} from "./properties";
import { type CliRange, CliUsageError, type Ranges } from "./ranges";
import type { CliColumn, CliTable, CliValue } from "./table";

const DAY_MS = 86_400_000;
const MAX_PART_DAYS = 62;
const TIMES = ["day", "hour", "hour_of_day", "weekday"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** One saved goal or funnel of a site. */
export interface SavedDefinition {
  id: string;
  kind: string;
  name: string;
  configJson: string;
  configVersion: number;
}

export interface CliOptions {
  by?: string;
  and?: string;
  metric?: string;
  after?: string;
  before?: string;
}

/** One query of the core. The shapes below are the parts of its results in use. */
export type RunQuery = <T>(
  type: string,
  view: string | undefined,
  params: object | undefined,
  time: { from: number; to: number },
  filter: string | undefined,
  /** Called instead of `cut`, for a read that may not be the one to show. */
  onMore?: () => void,
) => Promise<T>;

export interface ReadInput {
  name: CommandName;
  args: readonly string[];
  options: CliOptions;
  /** Whether an administrator shares event properties, regions and cities. */
  details: boolean;
  site: { name: string };
  definitions: readonly SavedDefinition[];
  filter?: string;
  ranges: Ranges;
  query: RunQuery;
  /** This is one of the groups of --and. */
  part?: boolean;
  /** Collects what the model has to know to read the rows. */
  note: (text: string) => void;
  /** Called when the source has more rows than were read. */
  cut: () => void;
}

interface Counts {
  views: number;
  sessions: number;
  visitors?: number | null;
}
interface Measures extends Counts {
  bounces: number;
  totalDurationMs: number;
}
interface Quantiles {
  p50: number | null;
  p75: number | null;
  p95: number | null;
  samples: number;
}
interface Conversion {
  total: number;
  converted: number;
  conversionRate: number | null;
}
interface GoalCounts {
  sessions: Conversion;
  visitors: Conversion;
}
type ExploreValue =
  string | number | null | undefined | { value: string | number | null };
interface ExploreRows {
  rows: Array<{
    dimensions: Record<string, { value: string | number | null } | undefined>;
    measures: Record<string, ExploreValue>;
    statistics?: Record<string, object | undefined>;
  }>;
  pagination?: { hasMore?: boolean };
  page?: { nextCursor?: string | null };
}

export const round = (value: number, digits = 4): number =>
  Math.round(value * 10 ** digits) / 10 ** digits;
const numberOf = (value: ExploreValue): number | null => {
  const plain =
    value !== null && typeof value === "object" ? value.value : value;
  return plain === null || plain === undefined ? null : Number(plain);
};
/** Some currencies have three or four decimals. */
const money = (minor: string | number | null | undefined, exponent: number) =>
  round(Number(minor ?? 0) / 10 ** exponent, Math.max(2, exponent));
const eq = (field: string, value: string) =>
  `${field} eq ${JSON.stringify(value)}`;
const both = (...conditions: Array<string | undefined>) =>
  conditions
    .filter(Boolean)
    .map((condition) => `(${condition})`)
    .join(" and ") || undefined;

const COUNTS: CliColumn[] = [
  { name: "views", add: true },
  { name: "sessions" },
  { name: "visitors" },
];
const RATES: CliColumn[] = [{ name: "bounce_rate" }, { name: "avg_session_s" }];
export const WIDE: CliColumn[] = [...COUNTS, ...RATES];
const countsOf = (x: Counts): CliValue[] => [
  x.views,
  x.sessions,
  x.visitors ?? null,
];
export const wideOf = (x: Measures): CliValue[] => [
  ...countsOf(x),
  x.sessions ? round(x.bounces / x.sessions) : null,
  x.sessions ? round(x.totalDurationMs / x.sessions / 1000, 1) : null,
];

const BOX_NAMES: Record<string, string> = { lower: "min", upper: "max" };

/** The steps of a funnel by their conditions. */
export const funnelTable = (
  conditions: readonly string[],
  steps: readonly {
    sessions: number;
    progression: {
      count: number;
      conversionRate: number | null;
      stepConversionRate: number | null;
    };
  }[],
  scope: "session" | "visitor" = "session",
): CliTable => ({
  columns: [
    { name: "step", key: true },
    // What the rates are of.
    { name: `${scope}s` },
    { name: "rate_from_first" },
    { name: "rate_from_previous" },
  ],
  rows: steps.map(({ progression }, i) => [
    `${i + 1}. ${conditions[i] ?? ""}`,
    progression.count,
    round(progression.conversionRate ?? 0),
    round(progression.stepConversionRate ?? 0),
  ]),
});

/** Reads one period of a command as a table. */
export async function readCommand(
  input: ReadInput,
  time: CliRange,
  limit: number,
): Promise<CliTable> {
  const { name, args, options, ranges, definitions, note, cut } = input;
  const TRAFFIC_BY = trafficBy(input.details);
  const { by, and } = options;
  const [subject] = args;
  const query = <T>(
    type: string,
    view?: string,
    params?: object,
    at = time,
    onMore?: () => void,
  ) => input.query<T>(type, view, params, at, input.filter, onMore);
  const allow = (values: readonly string[]) => {
    if (by !== undefined && !values.includes(by))
      throw new CliUsageError(
        `${name}${subject ? " NAME" : ""} --by takes ${values.join(", ")}, not "${by}". For one ${by}, use --filter.`,
      );
  };
  const key = (column = by ?? "day"): CliColumn => ({
    name: column,
    key: true,
  });
  const at = (ms: number) =>
    by === "hour" ? ranges.hourOf(ms) : ranges.dayOf(ms);

  /** The largest values of a breakdown that filters can select. */
  const largest = async (
    field: string,
    size = MAX_FILTERED_VALUES,
  ): Promise<string[]> => {
    // One more of these, as visits without a referrer have no domain to select.
    const list = async (view: string, params: object, label: string) =>
      (
        await query<{ items: Array<Record<string, unknown>> }>(
          "traffic",
          view,
          params,
        )
      ).items.map((item) => item[label]);
    const values = await (field === "page"
      ? list("pages", { limit: size + 1 }, "pathname")
      : field === "source"
        ? list("referrers", { limit: size + 1 }, "referrer")
        : field === "channel"
          ? list("channels", { limit: 20 }, "channel")
          : list(
              "breakdown",
              { dimension: DIMENSIONS[field], limit: size + 1 },
              "label",
            ));
    const named = values.filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
    if (named.length > size) {
      cut();
      note(`Only the ${size} largest by ${field}.`);
    }
    if (named.length < values.length)
      note(
        field === "source"
          ? "Direct visits have no source and are not listed; use --by channel for them."
          : `Those without a known ${field} are not listed.`,
      );
    return named.slice(0, size);
  };
  /** The same command once for each value, told apart by a filter. */
  const forEach = async (
    field: string,
    read: (part: ReadInput) => Promise<CliTable>,
    size?: number,
  ) => {
    const values = await largest(field, size);
    return Promise.all(
      values.map(async (value) => ({
        value,
        table: await read({
          ...input,
          filter: both(input.filter, eq(FILTERED[field]!, value)),
        }),
      })),
    );
  };
  const splitRows = async (
    columns: CliColumn[],
    pick: (table: CliTable) => CliValue[] | undefined = (table) =>
      table.rows[0],
  ) => {
    const field = by!;
    const parts = await forEach(field, (part) =>
      readCommand(
        { ...part, options: { metric: options.metric } },
        time,
        limit,
      ),
    );
    return {
      columns: [key(), ...columns],
      rows: parts.map(({ value, table }) => [
        value,
        ...(pick(table) ?? columns.map(() => null)),
      ]),
    };
  };
  const explore = async (
    source: "session" | "visit",
    fields: readonly string[],
    metrics: Readonly<Record<string, string>>,
    size: number,
    onMore = cut,
  ) => {
    const day = fields.indexOf("day");
    const out = await query<ExploreRows>(
      "explore",
      undefined,
      {
        source,
        dimensions: fields.map((field, i) => ({
          id: `k${i}`,
          field: { kind: source, field: SESSION_FIELDS[field] },
        })),
        measures: Object.entries(metrics).map(([id, metric]) => ({
          id,
          operation: "metric",
          metric,
        })),
        ...(day >= 0 ? { interval: "day" } : {}),
        sort:
          day >= 0
            ? { id: `k${day}`, direction: "asc" }
            : { id: "sessions", direction: "desc" },
        page: { limit: size },
      },
      time,
      onMore,
    );
    if (out.pagination?.hasMore || out.page?.nextCursor) onMore();
    return out.rows.map((row) => ({
      keys: fields.map((field, i): CliValue => {
        const value = row.dimensions[`k${i}`]?.value ?? "";
        if (field === "day")
          return ranges.dayOf(
            typeof value === "number" ? value : Date.parse(value),
          );
        return String(value) || (field === "source" ? "(direct)" : "(none)");
      }),
      values: Object.keys(metrics).map((id) => numberOf(row.measures[id])),
    }));
  };

  const readTrafficPairs = async (): Promise<CliTable> => {
    const pair = [by, and];
    if (!by || !and || by === and || pair.some((x) => !TRAFFIC_BY.includes(x!)))
      throw new CliUsageError(
        `--and needs --by, and both take a different one of ${TRAFFIC_BY.join(", ")}.`,
      );
    if (DIMENSIONS[by] && DIMENSIONS[and]) {
      const { rows } = await query<{
        rows: Array<{
          label: string;
          cells: Array<Counts & { label: string }>;
        }>;
      }>("traffic", "cross_breakdown", {
        primaryDimension: DIMENSIONS[by],
        secondaryDimension: DIMENSIONS[and],
        primaryLimit: 10,
        secondaryLimit: 10,
      });
      return {
        columns: [key(by), key(and), ...COUNTS],
        rows: rows.flatMap((row) =>
          row.cells
            .filter((x) => x.views > 0)
            .map((x) => [row.label, x.label, ...countsOf(x)]),
        ),
      };
    }
    // Filters on these keep whole sessions. One on a page keeps its views only,
    // whose referrer is mostly the page before, so a page is only the outer one
    // when the other is a time.
    const byTime = pair.some((field) => TIMES.includes(field!));
    const outer = [
      "channel",
      "source",
      ...Object.keys(DIMENSIONS),
      ...(byTime ? ["page"] : []),
    ].find((field) => FILTERED[field] && pair.includes(field));
    if (SESSION_FIELDS[by] && SESSION_FIELDS[and]) {
      // All groups of each day can be too many. Then the largest are read.
      const canSplit = byTime && outer !== undefined;
      let whole = true;
      const reading = explore(
        "session",
        [by, and],
        { sessions: "sessions", views: "views" },
        100,
        () => void (whole = false),
      );
      const rows = await (canSplit
        ? reading.catch((error: unknown) => {
            whole = false;
            if (mcpErrorCode(error) !== "query_too_expensive") throw error;
            return [];
          })
        : reading);
      if (!whole && !canSplit) cut();
      if (whole || !canSplit)
        return {
          columns: [
            key(by),
            key(and),
            { name: "sessions", add: true },
            { name: "views", add: true },
          ],
          rows: rows.map(({ keys, values }) => [...keys, ...values]),
        };
    }
    if (byTime && SESSION_FIELDS[by] && SESSION_FIELDS[and])
      note("A session that goes on past midnight counts on both days.");
    if (!outer)
      throw new CliUsageError(
        `${by} and ${and} cannot be combined. Use --by ${by} with a --filter on the other.`,
      );
    const inner = outer === by ? and : by;
    const parts = await forEach(
      outer,
      (part) =>
        readCommand(
          { ...part, options: { by: inner }, part: true },
          time,
          Math.min(limit, 10),
        ),
      byTime ? Math.min(limit, MAX_FILTERED_VALUES) : undefined,
    );
    const [first] = parts;
    const swap = outer === and;
    const columns = (first?.table.columns ?? [key(inner)])
      .slice(1)
      .filter(({ name }) => ["views", "sessions", "visitors"].includes(name));
    const rows = parts.flatMap(({ value, table }) =>
      table.rows.map((row) => [
        ...(swap ? [row[0]!, value] : [value, row[0]!]),
        ...columns.map(
          (column) =>
            row[table.columns.findIndex(({ name }) => name === column.name)] ??
            null,
        ),
      ]),
    );
    const sessions = 2 + columns.findIndex(({ name }) => name === "sessions");
    if (byTime) {
      if (swap && inner !== "weekday")
        rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    } else rows.sort((a, b) => Number(b[sessions]) - Number(a[sessions]));
    return { columns: [key(by), key(and), ...columns], rows };
  };

  const readTraffic = async (): Promise<CliTable> => {
    if (and !== undefined) return readTrafficPairs();
    allow(TRAFFIC_BY);
    if (!by) {
      const { current } = await query<{ current: Measures }>(
        "traffic",
        "summary",
      );
      return { columns: WIDE, rows: [wideOf(current)] };
    }
    if (by === "day" || by === "hour") {
      if (by === "hour" && time.days > 31)
        throw new CliUsageError("--by hour takes at most 31 days.");
      const { points } = await query<{
        points: Array<Measures & { timestampMs: number }>;
      }>("traffic", "timeseries", { interval: by });
      return {
        columns: [key(), ...WIDE],
        rows: points.map((p) => [at(p.timestampMs), ...wideOf(p)]),
      };
    }
    if (by === "hour_of_day" || by === "weekday") {
      const sums = new Map<string, [number, number]>(
        (by === "weekday"
          ? WEEKDAYS
          : Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"))
        ).map((name) => [name, [0, 0]]),
      );
      // Each group of --and reads all of these again.
      if (input.part && time.days > MAX_PART_DAYS)
        throw new CliUsageError(
          `--and with ${by} takes at most ${MAX_PART_DAYS} days. Use a shorter range.`,
        );
      // The core reads at most 31 days of this at once.
      for (
        let from = time.from;
        from < time.to;
        from = ranges.shift(from, 28)
      ) {
        const part = {
          ...time,
          from,
          to: Math.min(time.to, ranges.shift(from, 28)),
        };
        const { cells } = await query<{
          cells: Array<[number, number, number]>;
        }>("traffic", "patterns", undefined, part);
        for (const [hour, views, sessions] of cells) {
          // Hours of the reporting time zone already.
          const local = new Date(hour * 3_600_000);
          const sum = sums.get(
            by === "weekday"
              ? WEEKDAYS[(local.getUTCDay() + 6) % 7]!
              : String(local.getUTCHours()).padStart(2, "0"),
          )!;
          sum[0] += views;
          sum[1] += sessions;
        }
      }
      note(
        "Totals over the range, not averages: a range may hold more of one weekday than of another. A session counts when it began.",
      );
      return {
        columns: [
          key(),
          { name: "views", add: true },
          { name: "sessions", add: true },
        ],
        rows: [...sums].map(([name, sum]) => [name, ...sum]),
      };
    }
    if (by === "page") {
      const { items } = await query<{
        items: Array<Counts & { pathname: string }>;
      }>("traffic", "pages", { limit });
      return {
        columns: [key(), ...COUNTS.slice(0, 2)],
        rows: items.map((x) => [x.pathname, x.views, x.sessions]),
      };
    }
    if (by === "source") {
      const { items } = await query<{
        items: Array<Counts & { referrer: string }>;
      }>("traffic", "referrers", { limit });
      return {
        columns: [key(), ...COUNTS],
        rows: items.map((x) => [x.referrer || "(direct)", ...countsOf(x)]),
      };
    }
    if (by === "channel") {
      const { items } = await query<{
        items: Array<Counts & { channel: string }>;
      }>("traffic", "channels", { limit: 20 });
      return {
        columns: [key(), ...COUNTS],
        rows: items.map((x) => [x.channel, ...countsOf(x)]),
      };
    }
    if (ENTRY_FIELDS.includes(by)) {
      const rows = await explore(
        "session",
        [by],
        { sessions: "sessions", views: "views", bounce_rate: "bounceRate" },
        limit,
      );
      return {
        columns: [
          key(),
          { name: "sessions", add: true },
          { name: "views", add: true },
          { name: "bounce_rate" },
        ],
        rows: rows.map(({ keys, values: [sessions, views, rate] }) => [
          ...keys,
          sessions!,
          views!,
          rate === null || rate === undefined ? null : round(rate),
        ]),
      };
    }
    if (PLACES.includes(by)) {
      const rows = await explore(
        "visit",
        [by],
        {
          views: "views",
          sessions: "sessions",
          visitors: "visitors",
          bounce: "bounceRate",
          duration: "avgDurationMs",
        },
        limit,
      );
      return {
        columns: [key(), ...COUNTS, ...RATES],
        rows: rows.map(
          ({ keys, values: [views, sessions, visitors, bounce, duration] }) => [
            ...keys,
            views!,
            sessions!,
            visitors!,
            round(bounce ?? 0),
            round((duration ?? 0) / 1000, 1),
          ],
        ),
      };
    }
    const [{ items }, extra] = await Promise.all([
      query<{ items: Array<Counts & { label: string }> }>(
        "traffic",
        "breakdown",
        { dimension: DIMENSIONS[by], limit },
      ),
      SESSION_FIELDS[by]
        ? explore(
            "visit",
            [by],
            {
              sessions: "sessions",
              bounce: "bounceRate",
              duration: "avgDurationMs",
            },
            100,
          ).catch(() => null)
        : undefined,
    ]);
    if (extra === null)
      note(
        "Bounce rate and average time are left out: they need a shorter range here.",
      );
    const rates = new Map(
      extra?.map(({ keys, values }) => [String(keys[0]), values]),
    );
    return {
      columns: [key(), ...COUNTS, ...(extra ? RATES : [])],
      rows: items.map((x) => {
        const [, bounce, duration] = rates.get(x.label || "(none)") ?? [];
        return [
          x.label || "(unknown)",
          ...countsOf(x),
          ...(extra
            ? [
                typeof bounce === "number" ? round(bounce) : null,
                typeof duration === "number" ? round(duration / 1000, 1) : null,
              ]
            : []),
        ];
      }),
    };
  };

  const eventName = subject === "purchase" ? "@purchase" : (subject ?? "");
  /** What the events carry, also outside the filter. */
  const readProperties = async (): Promise<EventProperty[]> => {
    if (eventName.startsWith("@")) return [...SYSTEM_PROPERTIES];
    const { items } = await input.query<{ items: EventProperty[] }>(
      "events",
      "fields",
      { eventName, limit: 100 },
      time,
      undefined,
    );
    return items;
  };
  const readProps = async (): Promise<CliTable> => {
    allow([]);
    if (!subject) throw new CliUsageError("props needs the name of an event.");
    const properties = await readProperties();
    if (eventName.startsWith("@"))
      note("The amount of orders is in the command revenue.");
    if (!input.details) note(NOT_SHARED);
    return {
      columns: [key("property"), { name: "type" }, { name: "events" }],
      rows: properties.map(({ path, valueType, events }) => [
        propertyName(path),
        valueType,
        events || null,
      ]),
    };
  };
  /** Events counted by a property, or a number that they carry. */
  const readEventValues = async (): Promise<CliTable> => {
    const { metric } = options;
    const fields = Object.keys(EVENT_FIELDS).filter(
      (field) => input.details || !PLACES.includes(field),
    );
    if (metric !== undefined && !isPropertyName(metric))
      throw new CliUsageError(
        `--metric takes a property that is a number, such as prop.price, not "${metric}".`,
      );
    if (!isPropertyName(by)) allow(["day", "prop.NAME", ...fields]);
    const properties =
      metric || isPropertyName(by) ? await readProperties() : [];
    const propertyOf = (wanted: string) => {
      const { path, valueType } = findProperty(wanted, eventName, properties);
      return { kind: "property", path, valueType };
    };
    const measured = metric ? propertyOf(metric) : null;
    if (measured && measured.valueType !== "number")
      throw new CliUsageError(
        `${metric} is a ${measured.valueType}, not a number. Use --by ${metric}.`,
      );
    const count = (entity: string) => ({
      id: `${entity}s`,
      operation: "count",
      entity,
    });
    const out = await query<ExploreRows>("explore", undefined, {
      source: "event",
      eventTargets: [
        `${eventName.startsWith("@") ? "system" : "custom"}:${eventName}`,
      ],
      dimensions: by
        ? [
            {
              id: "k",
              field: isPropertyName(by)
                ? propertyOf(by)
                : by === "day"
                  ? { kind: "event", field: "occurredAt" }
                  : { kind: "visit", field: EVENT_FIELDS[by] },
            },
          ]
        : [],
      measures: measured
        ? [
            { id: "events", operation: "count_present", field: measured },
            { id: "sum", operation: "sum", field: measured },
            { id: "avg", operation: "avg", field: measured },
          ]
        : ["event", "session", "visitor"].map(count),
      ...(measured && {
        statistics: [{ id: "box", operation: "box_summary", field: measured }],
      }),
      ...(by === "day" && { interval: "day" }),
      ...(by && {
        sort:
          by === "day"
            ? { id: "k", direction: "asc" }
            : { id: "events", direction: "desc" },
      }),
      page: { limit: by === "day" ? 100 : limit },
    });
    if (out.pagination?.hasMore || out.page?.nextCursor) cut();
    if (isPropertyName(by))
      refuseIdentifiers(
        by,
        out.rows.map(({ measures }) => numberOf(measures.events) ?? 0),
      );
    const box = measured ? ["lower", "q1", "median", "q3", "upper"] : [];
    const names = measured
      ? ["events", "sum", "avg"]
      : ["events", "sessions", "visitors"];
    const labelOf = (value: string | number | null) =>
      by === "day"
        ? ranges.dayOf(
            typeof value === "number" ? value : Date.parse(String(value)),
          )
        : value === null || value === ""
          ? "(none)"
          : String(value);
    return {
      columns: [
        ...(by ? [key()] : []),
        ...names.map((column) => ({
          name: column,
          add: column === "events" || column === "sum",
        })),
        ...box.map((column) => ({
          name: BOX_NAMES[column] ?? column,
        })),
      ],
      rows: out.rows.map(({ dimensions, measures, statistics }) => {
        const spread = (statistics?.box ?? {}) as Record<string, ExploreValue>;
        return [
          ...(by ? [labelOf(dimensions.k?.value ?? null)] : []),
          ...[
            ...names.map((column) => numberOf(measures[column])),
            ...box.map((column) => numberOf(spread[column])),
          ].map((x) => (x === null ? null : round(x))),
        ];
      }),
    };
  };

  const readEvents = async (): Promise<CliTable> => {
    if (
      subject &&
      (options.metric !== undefined ||
        isPropertyName(by) ||
        PLACES.includes(by ?? ""))
    )
      return readEventValues();
    allow(subject ? ["day", ...Object.keys(FILTERED)] : ["day"]);
    const columns: CliColumn[] = [
      { name: "events", add: true },
      { name: "sessions" },
      { name: "visitors" },
    ];
    const series = (filter = input.filter) =>
      input.query<{
        series: Array<{ key: string; eventName: string; isOther?: boolean }>;
        data: Array<{
          timestampMs: number;
          eventsBySeries: Record<string, number>;
        }>;
      }>("events", "timeseries", undefined, time, filter);
    const types = async (size: number, filter = input.filter) =>
      (
        await input.query<{ items: Array<Counts & { label: string }> }>(
          "events",
          "types",
          { limit: size },
          time,
          filter,
        )
      ).items;
    if (!subject) {
      if (by) {
        const { series: names, data } = await series();
        return {
          columns: [
            key(),
            ...names.map(({ eventName, isOther }) => ({
              name: eventName,
              add: true,
              ...(isOther && { rest: true }),
            })),
          ],
          rows: data.map((p) => [
            at(p.timestampMs),
            ...names.map((s) => p.eventsBySeries[s.key] ?? 0),
          ]),
        };
      }
      return {
        columns: [key("event"), ...columns],
        rows: (await types(limit)).map((x) => [x.label, ...countsOf(x)]),
      };
    }
    if (by && by !== "day") return splitRows(columns);
    const wanted = eventName;
    // Both lists hold the most frequent events only, and this one may be rare.
    const system = wanted.startsWith("@");
    const only = both(
      input.filter,
      system ? eq("event.key", `system:${wanted}`) : eq("event.name", wanted),
    );
    const item = (await types(100, only)).find(({ label }) => label === wanted);
    const daily = [key(), columns[0]!, ...(system ? [] : [columns[2]!])];
    if (!item) {
      if (!input.filter)
        note(
          `${wanted} did not occur. Events in this range: ${(await types(100)).map(({ label }) => label).join(", ") || "none"}.`,
        );
      return by ? { columns: daily, rows: [] } : { columns, rows: [[0, 0, 0]] };
    }
    if (!by) return { columns, rows: [countsOf(item)] };
    if (system) {
      const { series: names, data } = await series(only);
      const id = names.find(({ eventName }) => eventName === wanted)?.key ?? "";
      return {
        columns: daily,
        rows: data.map((p) => [at(p.timestampMs), p.eventsBySeries[id] ?? 0]),
      };
    }
    const { trend } = await query<{
      trend: {
        data: Array<{ timestampMs: number; events: number; visitors: number }>;
      };
    }>("events", "detail", { eventName: subject });
    return {
      columns: daily,
      rows: trend.data.map((p) => [at(p.timestampMs), p.events, p.visitors]),
    };
  };

  const readGoal = async (): Promise<CliTable> => {
    allow(["day", ...Object.keys(FILTERED)]);
    const columns: CliColumn[] = [
      { name: "sessions" },
      { name: "converted_sessions" },
      { name: "session_rate" },
      { name: "visitors" },
      { name: "converted_visitors" },
      { name: "visitor_rate" },
    ];
    const goal = definitions.find(
      (d) => d.kind === "goal" && (d.name === subject || d.id === subject),
    );
    if (!goal && isAboutWhole(subject))
      throw new CliUsageError(WHOLE_CONDITION);
    if (!goal && !/["[]|isNull/.test(subject!))
      throw new CliUsageError(
        `There is no goal "${subject}" on ${input.site.name}. Goals: ${namesOf(definitions, "goal")}. A condition looks like 'event.name eq "signup"'.`,
      );
    if (by && by !== "day") return splitRows(columns);
    const params = goal ? { goalId: goal.id } : { expression: subject };
    const valuesOf = ({ sessions, visitors }: GoalCounts): CliValue[] =>
      [sessions, visitors].flatMap((x) => [
        x.total,
        x.converted,
        round(x.conversionRate ?? 0),
      ]);
    if (by) {
      const { timeseries } = await query<{
        timeseries: Array<GoalCounts & { timestampMs: number }>;
      }>("goal", "timeseries", params);
      return {
        columns: [key(), ...columns],
        rows: timeseries.map((p) => [at(p.timestampMs), ...valuesOf(p)]),
      };
    }
    const { summary } = await query<{ summary: GoalCounts }>(
      "goal",
      "summary",
      params,
    );
    return { columns, rows: [valuesOf(summary)] };
  };

  const readFunnel = async (): Promise<CliTable> => {
    allow([]);
    const funnel = definitions.find(
      (d) => d.kind === "funnel" && (d.name === subject || d.id === subject),
    );
    if (!funnel)
      throw new CliUsageError(
        `There is no funnel "${subject ?? ""}" on ${input.site.name}. Funnels: ${namesOf(definitions, "funnel")}. For one that is not saved, give the conditions of its steps.`,
      );
    const data = await query<{
      funnel: {
        progressionScope: "session" | "visitor";
        steps: Array<{ filterDsl: string }>;
      };
      analysis: { steps: Parameters<typeof funnelTable>[1] };
    }>("funnel", undefined, { funnelId: funnel.id });
    return funnelTable(
      data.funnel.steps.map(({ filterDsl }) =>
        sharedCondition(filterDsl, input.details),
      ),
      data.analysis.steps,
      data.funnel.progressionScope,
    );
  };

  const readRevenue = async (): Promise<CliTable> => {
    allow(Object.keys(REVENUE_BY));
    interface Currency {
      currency: string;
      exponent: number;
    }
    const currency = key("currency");
    const revenue: CliColumn[] = [
      { name: "revenue", add: true },
      { name: "orders", add: true },
    ];
    if (!by) {
      const data = await query<{
        visitors: number;
        currencies: Array<
          Currency & {
            netMinor: string;
            orders: number;
            averageOrderValueMinor: string | null;
            buyers: number;
            conversionRate: number | null;
          }
        >;
      }>("revenue", "summary");
      return {
        columns: [
          currency,
          ...revenue,
          { name: "average_order" },
          { name: "buyers" },
          { name: "visitors" },
          { name: "buyer_rate" },
        ],
        rows: data.currencies.map((c) => [
          c.currency,
          money(c.netMinor, c.exponent),
          c.orders,
          money(c.averageOrderValueMinor, c.exponent),
          c.buyers,
          data.visitors,
          round(c.conversionRate ?? 0),
        ]),
      };
    }
    if (by === "day") {
      const data = await query<{
        currencies: Array<
          Currency & {
            points: Array<{
              timestamp: string;
              netMinor: string;
              orders: number;
            }>;
          }
        >;
      }>("revenue", "timeseries");
      return {
        columns: [key(), currency, ...revenue],
        rows: data.currencies.flatMap((c) =>
          c.points.map((p) => [
            ranges.dayOf(Date.parse(p.timestamp)),
            c.currency,
            money(p.netMinor, c.exponent),
            p.orders,
          ]),
        ),
      };
    }
    interface Amounts {
      netMinor: string;
      orders: number;
    }
    const data = await query<{
      currencies: Array<
        Currency & {
          items: Array<Amounts & { value: string; visitors: number | null }>;
          other: (Amounts & { values: number }) | null;
          unknown: Amounts | null;
        }
      >;
    }>("revenue", "breakdown", { dimension: REVENUE_BY[by], limit });
    for (const { currency: name, exponent, other } of data.currencies)
      if (other) {
        cut();
        note(
          `Not listed: ${other.values} more with ${other.orders} orders and ${money(other.netMinor, exponent)} ${name}.`,
        );
      }
    return {
      columns: [key(), currency, ...revenue, { name: "visitors" }],
      rows: data.currencies.flatMap((c) =>
        [
          ...c.items,
          ...(c.unknown ? [{ ...c.unknown, value: "", visitors: null }] : []),
        ].map((x) => [
          x.value || "(none)",
          c.currency,
          money(x.netMinor, c.exponent),
          x.orders,
          x.visitors,
        ]),
      ),
    };
  };

  /** The visits before each conversion, without any credit. */
  const readJourneys = async (conversion: object): Promise<CliTable> => {
    if (and !== undefined && !ATTRIBUTION_BY[and])
      throw new CliUsageError(
        `--and takes ${Object.keys(ATTRIBUTION_BY).join(", ")} here, not "${and}".`,
      );
    const { groups } = await query<{
      groups: Array<{
        currency?: string;
        conversions: number;
        attributed: number;
        paths: Array<{
          steps: string[];
          earlier: boolean;
          conversions: number;
          averageDelayMs: number | null;
        }>;
        other: { paths: number; conversions: number } | null;
        sessions: Array<{
          from: number;
          to: number | null;
          conversions: number;
        }>;
        delays: Array<{
          fromMs: number;
          toMs: number | null;
          conversions: number;
        }>;
      }>;
    }>("attribution", "paths", {
      conversion,
      dimension: ATTRIBUTION_BY[and ?? "channel"],
      limit,
    });
    const paid = groups.some(({ currency }) => currency);
    note(
      "Only visits in the 30 days before the conversion are known. The visit with the conversion counts as well.",
    );
    const hours = (ms: number) => {
      const count = ms / 3_600_000;
      return count < 24 ? `${count}h` : `${count / 24}d`;
    };
    const rows = groups.flatMap((group) => {
      const row = (label: string, ...values: CliValue[]): CliValue[] => [
        label,
        ...(paid ? [group.currency ?? ""] : []),
        ...values,
      ];
      if (by === "path") {
        if (group.other) {
          cut();
          note(
            `Not listed: ${group.other.paths} more paths with ${group.other.conversions} conversions.`,
          );
        }
        return group.paths.map(
          ({ steps, earlier, conversions, averageDelayMs }) =>
            row(
              steps.length > 0
                ? (earlier ? "… > " : "") +
                    steps.map((step) => step || "(none)").join(" > ")
                : "(no known visit)",
              conversions,
              averageDelayMs === null
                ? null
                : round(averageDelayMs / 3_600_000, 1),
            ),
        );
      }
      const unknown = group.conversions - group.attributed;
      return [
        ...(by === "visits"
          ? group.sessions.map(({ from, to, conversions }) =>
              row(
                to === null
                  ? `${from} or more`
                  : to - from > 1
                    ? `${from} to ${to - 1}`
                    : String(from),
                conversions,
              ),
            )
          : group.delays.map(({ fromMs, toMs, conversions }) =>
              row(
                toMs === null
                  ? `over ${hours(fromMs)}`
                  : `${hours(fromMs)} to ${hours(toMs)}`,
                conversions,
              ),
            )),
        ...(unknown > 0 ? [row("(no known visit)", unknown)] : []),
      ];
    });
    return {
      columns: [
        key(),
        ...(paid ? [key("currency")] : []),
        { name: "conversions", add: true },
        ...(by === "path" ? [{ name: "avg_hours" }] : []),
      ],
      rows,
    };
  };

  const readAttribution = async (): Promise<CliTable> => {
    allow([...Object.keys(ATTRIBUTION_BY), ...JOURNEY_BY]);
    if (!subject)
      throw new CliUsageError(
        "attribution needs purchase, an event name or a goal name.",
      );
    const goal = definitions.find(
      (d) => d.kind === "goal" && (d.name === subject || d.id === subject),
    );
    const conversion = /^@?purchase$/.test(subject)
      ? { kind: "purchase" }
      : goal
        ? { kind: "goal", goalId: goal.id }
        : {
            kind: "event",
            eventKey: subject,
          };
    if (JOURNEY_BY.includes(by ?? "")) return readJourneys(conversion);
    const column = by ?? "channel";
    interface Credited {
      credits: Record<string, { conversions: number; netMinor?: string }>;
    }
    const { groups } = await query<{
      groups: Array<{
        currency?: string;
        exponent?: number;
        items: Array<Credited & { value: string }>;
        other: (Credited & { values: number }) | null;
        unattributed: Credited | null;
      }>;
    }>("attribution", "report", {
      conversion,
      dimension: ATTRIBUTION_BY[column],
      limit,
    });
    // Also without any order, or the other period of a comparison differs.
    const paid =
      conversion.kind === "purchase" ||
      groups.some(({ exponent }) => exponent !== undefined);
    for (const { other } of groups)
      if (other) {
        cut();
        const [credit] = Object.values(other.credits);
        note(
          `Not listed: ${other.values} more with ${round(credit?.conversions ?? 0, 2)} conversions.`,
        );
      }
    if (groups.some(({ unattributed }) => unattributed))
      note("(not attributed) holds conversions without a known visit before.");
    return {
      columns: [
        key(column),
        ...(paid ? [key("currency")] : []),
        { name: "conversions", add: true },
        ...(paid ? [{ name: "revenue", add: true }] : []),
      ],
      rows: groups.flatMap(({ currency, exponent, items, unattributed }) =>
        [
          ...items,
          ...(unattributed
            ? [{ ...unattributed, value: "(not attributed)" }]
            : []),
        ].map((x) => {
          const [credit] = Object.values(x.credits);
          return [
            x.value || "(none)",
            ...(paid ? [currency ?? ""] : []),
            round(credit?.conversions ?? 0, 2),
            ...(paid ? [money(credit?.netMinor, exponent ?? 0)] : []),
          ];
        }),
      ),
    };
  };

  const readRetention = async (): Promise<CliTable> => {
    allow(["day", "week"]);
    if (time.to - time.from > 90 * DAY_MS)
      throw new CliUsageError("retention takes at most 90 days.");
    const unit = by ?? "week";
    const { cohorts } = await query<{
      cohorts: Array<{
        bucket: number;
        size: number;
        periods: Array<{ index: number; rate: number }>;
        observation: {
          completePeriods: { from: number; through: number } | null;
          partialPeriods: number[];
        };
      }>;
    }>("retention", undefined, { granularity: unit });
    const last = Math.max(
      0,
      ...cohorts.flatMap(({ periods, observation }) => [
        ...periods.map(({ index }) => index),
        ...observation.partialPeriods,
        observation.completePeriods?.through ?? 0,
      ]),
    );
    const later = Array.from({ length: last }, (_, i) => i + 1);
    note(
      `after_N is the share that came back in the Nth ${unit} after the first. * marks a ${unit} that is not over. A visitor is new at the first visit inside the range, so the first rows also hold visitors who came before it; begin the range some weeks early.`,
    );
    return {
      columns: [
        key(`first_${unit}`),
        { name: "visitors", add: true },
        ...later.map((n) => ({ name: `after_${n}` })),
      ],
      rows: cohorts.map((c) => [
        ranges.dayOf(c.bucket),
        c.size,
        ...later.map((n) => {
          // Only periods with visits are listed. The others that were seen
          // had none, and the rest is still to come.
          const { completePeriods: seen, partialPeriods } = c.observation;
          const rate = round(
            c.periods.find(({ index }) => index === n)?.rate ?? 0,
          );
          if (partialPeriods.includes(n)) return `${rate}*`;
          return seen && n >= seen.from && n <= seen.through ? rate : null;
        }),
      ]),
    };
  };

  const readSpeed = async (): Promise<CliTable> => {
    allow(["day", ...Object.keys(FILTERED)]);
    const metric = options.metric ?? "lcp";
    if (!SPEED_METRICS.includes(metric))
      throw new CliUsageError(
        `--metric takes ${SPEED_METRICS.join(", ")}, not "${metric}".`,
      );
    const columns: CliColumn[] = [
      { name: "p50" },
      { name: "p75" },
      { name: "p95" },
      { name: "samples", add: true },
    ];
    const valuesOf = (x: Quantiles): CliValue[] => [
      x.p50,
      x.p75,
      x.p95,
      x.samples,
    ];
    if (!by) {
      const { metrics } = await query<{ metrics: Record<string, Quantiles> }>(
        "performance",
        "summary",
      );
      return {
        columns: [key("metric"), ...columns],
        rows: Object.entries(metrics)
          .filter(([name]) => !options.metric || name === metric)
          .map(([name, x]) => [name, ...valuesOf(x)]),
      };
    }
    note(`Metric: ${metric}.`);
    if (by === "day") {
      const { series } = await query<{
        series: Record<string, Array<Quantiles & { timestamp: string }>>;
      }>("performance", "timeseries");
      return {
        columns: [key(), ...columns],
        rows: (series[metric] ?? []).map((p) => [
          ranges.dayOf(Date.parse(p.timestamp)),
          ...valuesOf(p),
        ]),
      };
    }
    if (by !== "page" && by !== "country")
      return splitRows(columns, (table) =>
        table.rows.find(([name]) => name === metric)?.slice(1),
      );
    const { items } = await query<{
      items: Array<Quantiles & { label: string }>;
    }>("performance", "breakdown", { dimension: FILTERED[by], metric, limit });
    return {
      columns: [key(), ...columns],
      rows: items.map((x) => [x.label, ...valuesOf(x)]),
    };
  };

  /** The step next to one page, from all paths and not only the frequent. */
  const readNextTo = async (
    page: string,
    side: "after" | "before",
  ): Promise<CliTable> => {
    const node = `page:${page}`;
    const { sessions, flows } = await query<{
      sessions: number;
      flows: Array<{ step: number; next: string | null; sessions: number }>;
    }>("session_paths", undefined, {
      ...(side === "after"
        ? { start: node }
        : { end: node, direction: "backward" }),
      mergeIds: false,
      includeFlows: true,
      limit: 1,
    });
    note(
      sessions > 0
        ? `${sessions} sessions have the page. Counted from its first view in a session; a reload is no step.`
        : `No session has the page ${page}. traffic --by page lists them.`,
    );
    const none =
      side === "after" ? "(end of the session)" : "(start of the session)";
    return {
      columns: [
        key(side === "after" ? "next_page" : "previous_page"),
        { name: "sessions", add: true },
        { name: "share" },
      ],
      rows: flows
        .filter(({ step }) => step === 1)
        .sort((a, b) => b.sessions - a.sessions)
        .map(({ next, sessions: count }) => [
          next === null
            ? none
            : next.replace(/^page:/, "").replace(/^other$/, "(other pages)"),
          count,
          `${round((count / sessions) * 100, 1)}%`,
        ]),
    };
  };

  const readPaths = async (): Promise<CliTable> => {
    allow([]);
    const { after, before } = options;
    if (after !== undefined && before !== undefined)
      throw new CliUsageError("Use either --after or --before.");
    if (after !== undefined) return readNextTo(after, "after");
    if (before !== undefined) return readNextTo(before, "before");
    const { paths, other } = await query<{
      paths: Array<{ steps: string[]; more?: boolean; sessions: number }>;
      other?: { paths: number; sessions: number };
    }>("session_paths", undefined, { limit: Math.min(50, limit) });
    if (other?.sessions)
      note(`${other.paths} other paths have ${other.sessions} sessions.`);
    return {
      columns: [key("path"), { name: "sessions", add: true }],
      rows: paths.map(({ steps, more, sessions }) => [
        steps.map((step) => step.replace(/^page:/, "")).join(" > ") +
          (more ? " > …" : ""),
        sessions,
      ]),
    };
  };

  switch (name) {
    case "traffic":
      return readTraffic();
    case "events":
      return readEvents();
    case "props":
      return readProps();
    case "goal":
      return readGoal();
    case "funnel":
      return readFunnel();
    case "revenue":
      return readRevenue();
    case "attribution":
      return readAttribution();
    case "retention":
      return readRetention();
    case "speed":
      return readSpeed();
    case "paths":
      return readPaths();
    default:
      throw new CliUsageError(`${name} cannot be read like this.`);
  }
}

/** Adds the days or hours in which nothing happened, which the core leaves out. */
export function fillTimes(
  table: CliTable,
  interval: "day" | "hour",
  range: CliRange,
  ranges: Ranges,
): CliTable {
  const rows = new Map(table.rows.map((row) => [row[0]!, row]));
  const empty = table.columns
    .slice(1)
    .map(({ name }) => (/rate|^avg_|^p\d\d$/.test(name) ? null : 0));
  // As the core does it: the hour that a clock change repeats is there twice.
  const { buckets } = zonedIntervalBuckets({
    fromMs: range.from,
    toMs: range.to,
    interval,
    timeZone: ranges.timeZone,
    maxBuckets: 1_000,
  });
  return {
    ...table,
    rows: buckets.map(({ startMs }) => {
      const label =
        interval === "day" ? ranges.dayOf(startMs) : ranges.hourOf(startMs);
      return rows.get(label) ?? [label, ...empty];
    }),
  };
}

export function namesOf(
  definitions: readonly SavedDefinition[],
  kind: string,
): string {
  return (
    definitions
      .filter((d) => d.kind === kind)
      .map((d) => d.name)
      .join(", ") || "none"
  );
}

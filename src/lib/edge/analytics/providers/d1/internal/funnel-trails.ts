import {
  type FilterDocument,
  type FunnelConfigV2,
  type FunnelStepV2,
  parseFunnelStepFilter,
} from "@/lib/edge/analytics/contract";

import {
  compileMarkedObservationSource,
  type ScopedDatasetSql,
  type SqlBinding,
} from "./scoped-dataset";

/** One letter per distinct step filter. GLOB reads these as themselves. */
const LETTERS =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** D1 accepts neither a longer pattern nor a wider row. */
const MAX_PATTERN_LENGTH = 50;
const MAX_COLUMNS = 100;

const ORDERED = "ORDER BY observed_at, observation_rank, sequence, source_id";
const filled = (column: string) => `TRIM(COALESCE(${column}, '')) != ''`;
const has = (letter: string) => `INSTR(steps, '${letter}') > 0`;
/** A row that takes part in a progression, and not only in the first count. */
const USABLE = `(observed_at IS NOT NULL AND ${filled("source_id")})`;

export interface FunnelTrailCount {
  readonly stepId: string;
  readonly stepIndex: number;
  readonly sessions: number;
  readonly visitors: number;
}
export interface FunnelTrailPlan {
  readonly sql: string;
  readonly bindings: readonly SqlBinding[];
  /** The counts of each funnel, from the only row of the statement. */
  readonly counts: (
    row: Readonly<Record<string, unknown>> | undefined,
  ) => FunnelTrailCount[][];
}

/** A letter for each distinct filter among these steps. */
function letterSteps(steps: readonly FunnelStepV2[]) {
  const letters = new Map<string, string>();
  const filters: FilterDocument[] = [];
  for (const step of steps) {
    if (letters.has(step.filterDsl)) continue;
    letters.set(step.filterDsl, LETTERS.charAt(filters.length));
    filters.push(parseFunnelStepFilter(step));
  }
  return { letters, filters };
}

/** What a trail matches once it reached each of these steps, in order. */
const patternsOf = (steps: readonly string[]) =>
  steps.map((_, index) => `*${steps.slice(0, index + 1).join("*|*")}*`);

/** Every visit and event that matches a filter, with the letters it earns. */
function compileFunnelObservations(
  dataset: ScopedDatasetSql,
  filters: readonly FilterDocument[],
  inlineTextLists: boolean,
) {
  const source = compileMarkedObservationSource(dataset, filters[0]!, false, {
    extraFilters: filters.slice(1),
    funnel: true,
    inlineTextLists,
  });
  const steps = filters
    .map(
      (_, index) =>
        `CASE WHEN ${index ? `match_${index}` : "is_goal"} THEN '${LETTERS.charAt(index)}' ELSE '' END`,
    )
    .join(" || ");
  // The OFFSET keeps SQLite from evaluating the filters again for the WHERE.
  // A row without any identity counts nowhere. Together these rows would form
  // one trail, which could outgrow the longest text that D1 accepts.
  const observations = (relation: string, columns: string) =>
    `SELECT * FROM (
    SELECT site_pk, session_id, visitor_id, ${columns}, ${steps} AS steps
    FROM ${relation} LIMIT -1 OFFSET 0
  ) WHERE steps != '' AND site_pk IS NOT NULL
    AND (${filled("session_id")} OR ${filled("visitor_id")})`;
  return {
    source: source.cte,
    bindings: source.bindings,
    select: `${observations("batch_visits", "started_at AS observed_at, 0 AS observation_rank, 0 AS sequence, CAST(visit_id AS TEXT) AS source_id")}
  UNION ALL
  ${observations("batch_events", "occurred_at, 1, COALESCE(sequence, 0), CAST(event_id AS TEXT)")}`,
  };
}

/**
 * Follows each visitor from the first step for as long as the funnel allows.
 * Takes the conversion window as its only binding.
 */
const visitorTrailsSql = (own: readonly string[]) => `
  SELECT site_pk, visitor_id, MAX(first_session) AS first_session,
    GROUP_CONCAT(steps, '|' ${ORDERED}) AS trail
  FROM (
    SELECT *, FIRST_VALUE(session_id) OVER first_step AS first_session,
      FIRST_VALUE(CASE WHEN ${has(own[0]!)} THEN observed_at END) OVER first_step AS first_at
    FROM funnel_observations
    WHERE ${USABLE} AND ${filled("visitor_id")}
      AND steps GLOB '*[${[...new Set(own)].join("")}]*'
    WINDOW first_step AS (
      PARTITION BY site_pk, visitor_id
      ORDER BY ${has(own[0]!)} DESC, observed_at, observation_rank, sequence, source_id
    )
  )
  WHERE observed_at <= first_at + ?
  GROUP BY site_pk, visitor_id
`;

/**
 * Counts any number of funnels in one pass over the visits and events.
 *
 * Each row gets a letter for every step filter it matches, and the rows of a
 * session, in order, become its trail: `a|b|ac`. A session has reached step
 * three if its trail matches `*a*|*b*|*c*`. The bar keeps one row from
 * completing two steps, and taking the first match of each step in turn finds
 * a way through a trail whenever there is one. So no step has to read, join
 * or sort the rows again.
 *
 * Returns null when the funnels do not fit one statement. The dataset must not
 * repeat an observation (`uniqueObservationIds`).
 */
export function buildFunnelTrailPlan(
  configs: readonly FunnelConfigV2[],
  dataset: ScopedDatasetSql,
  inlineTextLists = true,
): FunnelTrailPlan | null {
  const { letters, filters } = letterSteps(
    configs.flatMap((config) => config.steps),
  );
  const funnels = configs.map((config, slot) => {
    const steps = config.steps.map((step) => letters.get(step.filterDsl)!);
    const patterns = patternsOf(steps);
    // Names in SQL ignore case, so a letter cannot tell two of them apart.
    const visitor = `visitor_${LETTERS.indexOf(steps[0]!)}`;
    return { config, slot, steps, patterns, first: steps[0]!, visitor };
  });
  if (
    filters.length > LETTERS.length ||
    funnels.some(
      ({ patterns }) => patterns.at(-1)!.length > MAX_PATTERN_LENGTH,
    ) ||
    configs.reduce((sum, { steps }) => sum + steps.length * 2, 0) > MAX_COLUMNS
  )
    return null;

  const observations = compileFunnelObservations(
    dataset,
    filters,
    inlineTextLists,
  );
  const bindings = [...dataset.bindings, ...observations.bindings];
  const ctes = [
    dataset.ctes.trim(),
    observations.source,
    `funnel_observations AS MATERIALIZED (
  ${observations.select}
)`,
    `funnel_trails AS MATERIALIZED (
  SELECT site_pk, session_id, visitor_id, ${USABLE} AS usable,
    GROUP_CONCAT(steps, '|' ${ORDERED}) AS trail
  FROM funnel_observations
  GROUP BY site_pk, session_id, visitor_id, usable
)`,
  ];

  const parts: string[] = [];
  /** Adds one row with the sum over all sites of what each of them counts. */
  const count = (relation: string, columns: Record<string, string>) => {
    const names = Object.keys(columns);
    if (names.length === 0) return;
    parts.push(`(SELECT ${names.map((name) => `SUM(${name}) AS ${name}`).join(", ")} FROM (
  SELECT ${names.map((name) => `${columns[name]} AS ${name}`).join(",\n    ")}
  FROM ${relation} GROUP BY site_pk
))`);
  };
  const reached = (patterns: readonly string[]) =>
    `CASE ${patterns
      .map((pattern, index) => ({ pattern, index }))
      .reverse()
      .map(({ pattern, index }) => `WHEN trail GLOB '${pattern}' THEN ${index}`)
      .join(" ")} ELSE -1 END`;

  // Everything that matches the first step counts for it, also a row that
  // cannot start a progression because it lacks the identity to follow.
  count(
    "funnel_trails",
    Object.fromEntries(
      funnels.flatMap(({ slot, first }) =>
        (["session", "visitor"] as const).map((entity) => [
          `${entity}s_${slot}_0`,
          `COUNT(DISTINCT CASE WHEN INSTR(trail, '${first}') > 0 AND ${filled(`${entity}_id`)} THEN ${entity}_id END)`,
        ]),
      ),
    ),
  );

  const bySession = funnels.filter(
    ({ config }) => config.progressionScope === "session",
  );
  if (bySession.length > 0) {
    // Progress in a session belongs to the visitor who took the first step.
    // Nearly all sessions have one visitor, so their trail is already whole.
    // Only the others are put together again, if there are any.
    const visitors = [
      ...new Map(bySession.map(({ visitor, first }) => [visitor, first])),
    ];
    ctes.push(
      `funnel_shared_sessions AS MATERIALIZED (
  SELECT site_pk, session_id FROM funnel_trails
  WHERE usable AND ${filled("session_id")}
  GROUP BY site_pk, session_id HAVING COUNT(*) > 1
)`,
      `funnel_session_trails AS (
  SELECT site_pk, MAX(trail) AS trail, ${visitors.map(([visitor]) => `MAX(visitor_id) AS ${visitor}`).join(", ")}
  FROM funnel_trails
  WHERE usable AND ${filled("session_id")}
  GROUP BY site_pk, session_id HAVING COUNT(*) = 1
  UNION ALL
  SELECT site_pk, GROUP_CONCAT(steps, '|' ${ORDERED}), ${visitors
    .map(
      ([, first]) =>
        `JSON_GROUP_ARRAY(visitor_id ${ORDERED}) FILTER (WHERE ${has(first)}) ->> '$[0]'`,
    )
    .join(", ")}
  FROM funnel_shared_sessions
  CROSS JOIN funnel_observations USING (site_pk, session_id)
  WHERE ${USABLE}
  GROUP BY site_pk, session_id
)`,
    );
    count(
      `(SELECT site_pk, ${[
        ...visitors.map(([visitor]) => visitor),
        ...bySession.map(
          ({ slot, patterns }) => `${reached(patterns)} AS reached_${slot}`,
        ),
      ].join(", ")} FROM funnel_session_trails LIMIT -1 OFFSET 0)`,
      Object.fromEntries(
        bySession.flatMap(({ slot, steps: own, visitor }) =>
          own.slice(1).flatMap((_, index) => [
            [
              `sessions_${slot}_${index + 1}`,
              `COUNT(CASE WHEN reached_${slot} > ${index} THEN 1 END)`,
            ],
            [
              `visitors_${slot}_${index + 1}`,
              `COUNT(DISTINCT CASE WHEN reached_${slot} > ${index} AND ${filled(visitor)} THEN ${visitor} END)`,
            ],
          ]),
        ),
      ),
    );
  }

  // A visitor has a limited time after the first step, so each of these
  // funnels has a trail of its own that ends there.
  for (const { config, slot, steps: own, patterns } of funnels) {
    if (config.progressionScope === "session") continue;
    ctes.push(`funnel_visitor_trails_${slot} AS (${visitorTrailsSql(own)})`);
    bindings.push({ value: config.conversionWindowMs! });
    count(
      `(SELECT site_pk, first_session, ${reached(patterns)} AS reached
  FROM funnel_visitor_trails_${slot} LIMIT -1 OFFSET 0)`,
      Object.fromEntries(
        own.slice(1).flatMap((_, index) => [
          [
            `sessions_${slot}_${index + 1}`,
            `COUNT(DISTINCT CASE WHEN reached > ${index} AND ${filled("first_session")} THEN first_session END)`,
          ],
          [
            `visitors_${slot}_${index + 1}`,
            `COUNT(CASE WHEN reached > ${index} THEN 1 END)`,
          ],
        ]),
      ),
    );
  }

  return {
    sql: `WITH ${ctes.join(",\n")}
SELECT * FROM ${parts.join(" CROSS JOIN ")}`,
    bindings,
    counts: (row) =>
      configs.map((config, slot) =>
        config.steps.map((step, stepIndex) => ({
          stepId: step.id,
          stepIndex,
          sessions: Number(row?.[`sessions_${slot}_${stepIndex}`] ?? 0),
          visitors: Number(row?.[`visitors_${slot}_${stepIndex}`] ?? 0),
        })),
      ),
  };
}

export interface FunnelTrailMembership {
  readonly ctes: string;
  readonly bindings: readonly SqlBinding[];
  readonly relation: string;
  readonly identity: "session_id" | "visitor_id";
}

/**
 * The sessions, or the visitors, that reached a step or left right before it.
 * Reads the visits and events once, like `buildFunnelTrailPlan`, and on the
 * same terms: null when the funnel does not fit, and no repeated observations.
 */
export function buildFunnelTrailMembership(
  config: FunnelConfigV2,
  dataset: ScopedDatasetSql,
  stepIndex: number,
  outcome: "converted" | "dropoff" = "converted",
  inlineTextLists = true,
): FunnelTrailMembership | null {
  if (!config.steps[stepIndex]) throw new Error("funnel_step_not_found");
  // Nothing after this step can change who reached it.
  const steps = config.steps.slice(0, stepIndex + 1);
  const { letters, filters } = letterSteps(steps);
  const own = steps.map((step) => letters.get(step.filterDsl)!);
  const patterns = patternsOf(own);
  const reached = patterns.at(-1)!;
  if (reached.length > MAX_PATTERN_LENGTH) return null;

  const observations = compileFunnelObservations(
    dataset,
    filters,
    inlineTextLists,
  );
  const visitor = config.progressionScope === "visitor";
  const identity = visitor ? "visitor_id" : "session_id";
  const ctes = [
    observations.source,
    `funnel_observations AS (
  ${observations.select}
)`,
  ];
  const bindings = [...observations.bindings];
  if (stepIndex === 0) {
    // One match is enough here, in any order, and nobody leaves before it.
    ctes.push(`funnel_members AS (
  SELECT DISTINCT site_pk, ${identity} FROM funnel_observations
  WHERE ${outcome === "dropoff" ? "0" : `${USABLE} AND ${filled(identity)}`}
)`);
  } else {
    if (visitor) bindings.push({ value: config.conversionWindowMs! });
    ctes.push(
      `funnel_trails AS (${
        visitor
          ? visitorTrailsSql(own)
          : `
  SELECT site_pk, session_id, GROUP_CONCAT(steps, '|' ${ORDERED}) AS trail
  FROM funnel_observations
  WHERE ${USABLE} AND ${filled("session_id")}
  GROUP BY site_pk, session_id
`
      })`,
      `funnel_members AS (
  SELECT site_pk, ${identity} FROM funnel_trails
  WHERE ${
    outcome === "dropoff"
      ? `trail GLOB '${patterns.at(-2)!}' AND trail NOT GLOB '${reached}'`
      : `trail GLOB '${reached}'`
  }
)`,
    );
  }
  return {
    ctes: ctes.join(",\n"),
    bindings,
    relation: "funnel_members",
    identity,
  };
}

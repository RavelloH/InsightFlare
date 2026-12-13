/**
 * Bounded per-(site, hour) aggregation state, serialized as the checkpoint of
 * `event_hourly_aggregation_state`. Counts are always exact; field and numeric
 * statistics stop growing at their caps and are then flagged incomplete
 * (never silently truncated into "complete" numbers).
 */

export const AGGREGATION_SCHEMA_VERSION = 1;
export const AGGREGATION_FINGERPRINT = "m3-hourly-v1";

export const AGGREGATION_LIMITS = {
  sliceRows: 64,
  sliceNodes: 2048,
  sliceBytes: 64 * 1024,
  checkpointBytes: 128 * 1024,
  fieldDefinitions: 512,
  trackedNames: 64,
  pathBytes: 512,
  depth: 24,
  valuesPerField: 8,
  valueBytes: 128,
  catalogPerStep: 32,
  catalogPerSite: 2048,
} as const;

/** JSON type codes shared with the field catalog. */
export const JSON_TYPE = {
  null: 0,
  string: 1,
  number: 2,
  boolean: 3,
  object: 4,
  array: 5,
} as const;

function typeCode(value: unknown): number {
  if (value === null) return JSON_TYPE.null;
  if (Array.isArray(value)) return JSON_TYPE.array;
  switch (typeof value) {
    case "string":
      return JSON_TYPE.string;
    case "number":
      return JSON_TYPE.number;
    case "boolean":
      return JSON_TYPE.boolean;
    default:
      return JSON_TYPE.object;
  }
}

/**
 * Canonical pointer segment: RFC 6901 escaping (~0, ~1) plus the application
 * extension "~2" = any array element; a literal "~2" key is "~02" naturally.
 */
export function pointerSegment(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}
export const ARRAY_WILDCARD = "~2";

export interface NumericStat {
  /** Number of numeric occurrences. */
  c: number;
  /** Exact integer sum as a decimal string (integers only). */
  s: string;
  /** Floating sum of non-integer occurrences (inexact). */
  f: number;
  min: number;
  max: number;
  /** True once any non-integer or unsafe integer was seen. */
  x: boolean;
}

export interface NameAggregate {
  count: number;
  /** `${type}:${path}` → [events containing it, occurrences]. */
  fields: Record<string, [number, number]>;
  numeric: Record<string, NumericStat>;
  /** `${type}:${path}` → suggested scalar JSON values (strings/bools/null). */
  values: Record<string, string[]>;
  /** Fields whose value suggestions overflowed. */
  overflow: string[];
  fieldsComplete: boolean;
}

export interface HourCheckpoint {
  v: number;
  names: Record<string, NameAggregate>;
  /** More than `trackedNames` names: counts come from SQL at publish. */
  countOverflow: boolean;
  fieldDefinitions: number;
  /** Catalog progress: index into the sorted candidate list. */
  catalogOffset: number;
}

export function emptyCheckpoint(): HourCheckpoint {
  return {
    v: AGGREGATION_SCHEMA_VERSION,
    names: {},
    countOverflow: false,
    fieldDefinitions: 0,
    catalogOffset: 0,
  };
}

export function parseCheckpoint(json: string): HourCheckpoint {
  try {
    const value = JSON.parse(json) as Partial<HourCheckpoint>;
    if (value && value.v === AGGREGATION_SCHEMA_VERSION && value.names)
      return value as HourCheckpoint;
  } catch {
    // A corrupt or old checkpoint restarts the hour.
  }
  return emptyCheckpoint();
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function nameAggregate(checkpoint: HourCheckpoint, nameId: number) {
  const key = String(nameId);
  let entry = checkpoint.names[key];
  if (!entry) {
    entry = {
      count: 0,
      fields: {},
      numeric: {},
      values: {},
      overflow: [],
      fieldsComplete: true,
    };
    checkpoint.names[key] = entry;
  }
  return entry;
}

function addNumber(stat: NumericStat | undefined, value: number): NumericStat {
  const next = stat ?? {
    c: 0,
    s: "0",
    f: 0,
    min: value,
    max: value,
    x: false,
  };
  next.c += 1;
  if (Number.isSafeInteger(value))
    next.s = (BigInt(next.s) + BigInt(value)).toString();
  else {
    next.f += value;
    next.x = true;
  }
  if (value < next.min) next.min = value;
  if (value > next.max) next.max = value;
  return next;
}

/** Count an event whose payload exceeded the slice budget (count only). */
export function addCountOnly(checkpoint: HourCheckpoint, nameId: number) {
  const entry = nameAggregate(checkpoint, nameId);
  entry.count += 1;
  entry.fieldsComplete = false;
}

/** Fold one complete event into the hour aggregate in a single pass. */
export function addEvent(
  checkpoint: HourCheckpoint,
  nameId: number,
  properties: unknown,
): void {
  if (
    !checkpoint.names[String(nameId)] &&
    Object.keys(checkpoint.names).length >= AGGREGATION_LIMITS.trackedNames
  ) {
    // Counts for untracked names are recomputed exactly by SQL at publish.
    checkpoint.countOverflow = true;
    return;
  }
  const entry = nameAggregate(checkpoint, nameId);
  entry.count += 1;
  if (!entry.fieldsComplete) return;
  const seen = new Set<string>();
  const visit = (value: unknown, path: string, depth: number) => {
    if (!entry.fieldsComplete) return;
    const type = typeCode(value);
    if (path !== "") {
      if (
        depth > AGGREGATION_LIMITS.depth ||
        utf8Length(path) > AGGREGATION_LIMITS.pathBytes
      ) {
        entry.fieldsComplete = false;
        return;
      }
      const key = `${type}:${path}`;
      let field = entry.fields[key];
      if (!field) {
        if (
          checkpoint.fieldDefinitions >= AGGREGATION_LIMITS.fieldDefinitions
        ) {
          entry.fieldsComplete = false;
          return;
        }
        checkpoint.fieldDefinitions += 1;
        field = entry.fields[key] = [0, 0];
      }
      if (!seen.has(key)) {
        seen.add(key);
        field[0] += 1;
      }
      field[1] += 1;
      if (type === JSON_TYPE.number)
        entry.numeric[path] = addNumber(entry.numeric[path], value as number);
      if (
        type === JSON_TYPE.string ||
        type === JSON_TYPE.boolean ||
        type === JSON_TYPE.null
      ) {
        const json = JSON.stringify(value);
        const values = (entry.values[key] ??= []);
        if (!values.includes(json) && !entry.overflow.includes(key)) {
          if (
            values.length >= AGGREGATION_LIMITS.valuesPerField ||
            utf8Length(json) > AGGREGATION_LIMITS.valueBytes
          )
            entry.overflow.push(key);
          else values.push(json);
        }
      }
    }
    if (type === JSON_TYPE.array) {
      for (const item of value as unknown[])
        visit(item, `${path}/${ARRAY_WILDCARD}`, depth + 1);
    } else if (type === JSON_TYPE.object) {
      for (const [key, item] of Object.entries(
        value as Record<string, unknown>,
      ))
        visit(item, `${path}/${pointerSegment(key)}`, depth + 1);
    }
  };
  visit(properties, "", 0);
}

/**
 * Serialize within the checkpoint cap. If too large, value suggestions and
 * then field statistics are dropped (flagged incomplete); counts never are.
 */
export function serializeCheckpoint(checkpoint: HourCheckpoint): string {
  let json = JSON.stringify(checkpoint);
  if (utf8Length(json) <= AGGREGATION_LIMITS.checkpointBytes) return json;
  for (const entry of Object.values(checkpoint.names)) {
    entry.overflow = [
      ...new Set([...entry.overflow, ...Object.keys(entry.values)]),
    ];
    entry.values = {};
  }
  json = JSON.stringify(checkpoint);
  if (utf8Length(json) <= AGGREGATION_LIMITS.checkpointBytes) return json;
  for (const entry of Object.values(checkpoint.names)) {
    entry.fields = {};
    entry.numeric = {};
    entry.values = {};
    entry.overflow = [];
    entry.fieldsComplete = false;
  }
  checkpoint.fieldDefinitions = 0;
  return JSON.stringify(checkpoint);
}

export interface CatalogCandidate {
  nameId: number;
  path: string;
  type: number;
  values: string[];
  overflow: boolean;
}

/** Deterministic catalog candidate order for resumable catalog steps. */
export function catalogCandidates(
  checkpoint: HourCheckpoint,
): CatalogCandidate[] {
  const out: CatalogCandidate[] = [];
  for (const nameKey of Object.keys(checkpoint.names).sort()) {
    const entry = checkpoint.names[nameKey]!;
    for (const key of Object.keys(entry.fields).sort()) {
      const split = key.indexOf(":");
      out.push({
        nameId: Number(nameKey),
        type: Number(key.slice(0, split)),
        path: key.slice(split + 1),
        values: entry.values[key] ?? [],
        overflow: entry.overflow.includes(key),
      });
    }
  }
  return out;
}

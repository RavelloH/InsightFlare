import type { DatabaseSync } from "node:sqlite";

import { executeCanvasCardTransforms } from "@/lib/analytics/canvas-transforms";
import type { TypedDataset } from "@/lib/analytics/dataset";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";
import type { Env } from "@/lib/edge/types";

import { readProjectPresetCard, REPORT } from "./real-data";

/**
 * Events of eight kinds of business, with what makes their figures easy to get
 * wrong: repeated orders, test records, values left out, several units and
 * currencies. Expected figures are worked out from the rows, never from the
 * cards under test.
 */
export type BusinessRow = Readonly<Record<string, unknown>>;

export const times = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));

const MINOR: Readonly<Record<string, number>> = { JPY: 1, KWD: 1000 };
const paid = (
  orderId: string,
  amount: number,
  currency: string,
  status: string,
  method: string,
  fee: number | null,
  isTest = false,
) => ({
  orderId,
  amount,
  amountCents: Math.round(amount * (MINOR[currency] ?? 100)),
  currency,
  fee,
  status,
  method,
  isTest,
});

const payment = [
  paid("o1", 100.5, "CNY", "success", "wechat", 0.6),
  paid("o2", 200, "CNY", "success", "alipay", 1.2),
  paid("o3", 50, "CNY", "failed", "m03", 0),
  paid("o4", 10.25, "USD", "success", "m04", 0.3),
  paid("o5", 20, "USD", "success", "m05", 0.6),
  paid("o6", 5000, "JPY", "success", "m06", 180),
  paid("o7", 1.234, "KWD", "success", "m07", 0.01),
  paid("o8", 0, "CNY", "success", "m08", 0),
  paid("o9", 999, "CNY", "success", "wechat", 6, true),
  paid("o10", 30, "USD", "pending", "m09", null),
  paid("o11", 300, "CNY", "success", "m10", 1.8),
  // The same order, reported twice.
  paid("o2", 200, "CNY", "success", "alipay", 1.2),
  paid("o13", 40, "USD", "success", "m11", 1.2),
  paid("o14", 60, "CNY", "success", "m12", 0.36),
  paid("o15", 70, "CNY", "success", "m13", 0.42),
  paid("o16", 80, "CNY", "success", "m14", 0.48),
];

const refund = [
  { orderId: "o1", amount: 50, currency: "CNY", reason: "damaged" },
  { orderId: "o1", amount: -50, currency: "CNY", reason: "reversal" },
  { orderId: "o2", amount: 30, currency: "CNY", reason: null },
  { orderId: "o4", amount: 5.5, currency: "USD" },
  { orderId: "o8", amount: 0, currency: "CNY", reason: "" },
  { orderId: "o6", amount: 1000, currency: "JPY", reason: "late" },
];

const quiz = times(40, (i) => ({
  得分: 40 + ((i * 13) % 61),
  等级: ["A", "B", "C", "D"][i % 4],
  isPassed: i % 4 === 3 ? "0" : "1",
  课程名称: ["数学", "英语", "物理"][i % 3],
}));

const level = times(40, (i) => ({
  difficulty: i % 3,
  passed: i % 5 < 3 ? 1 : 0,
  stars: (i * 3) % 4,
}));

const code = (i: number) =>
  i % 10 === 0 ? 500 : i % 10 === 5 ? 404 : i % 20 === 7 ? 429 : 200;
const api = times(40, (i) => ({
  route: ["/v1/users", "/v1/orders", "/v1/search", "/v1/export"][i % 4],
  status_code: code(i),
  duration_ms: 10 * (i + 1),
  ...(code(i) >= 400
    ? {
        error: {
          code:
            code(i) === 500
              ? "internal"
              : code(i) === 404
                ? "not_found"
                : "limited",
        },
      }
    : {}),
  tags: ["a", "b"],
  edge: { pop: { colo: { code: i % 2 ? "SIN" : "FRA" } } },
}));

/** The same requests, two of which hold text where the others hold a number. */
const drift = api.map((row, i) => ({
  ...row,
  ...(i === 13 ? { status_code: "503" } : {}),
  ...(i === 21 ? { duration_ms: "220ms" } : {}),
}));

/** Ten days of three accounts, the newest record last. */
const quota = times(30, (i) => {
  const account = i % 3;
  const limit = [1000, 5000, 10000][account]!;
  const used = (account + 1) * 90 * (Math.floor(i / 3) + 1);
  return {
    account_id: `acct-${account}`,
    used,
    limit,
    remaining: limit - used,
  };
});

const shipment = times(14, (i) => ({
  carrier: `carrier-${String(i % 13).padStart(2, "0")}`,
  weight: [2, 500, 1.5, 300, 10][i % 5]!,
  weightUnit: ["kg", "g", "kg", "g", "lb"][i % 5]!,
  distanceKm: 10 * (i + 1),
  shippingFee: i === 0 ? 0 : 5 + i,
  onTime: i % 4 !== 0,
}));

const job = times(30, (i) => ({
  job: { name: ["email", "export", "sync"][i % 3] },
  outcome: i % 6 === 0 ? "failed" : i % 6 === 3 ? "retried" : "success",
  items: [
    { sku: "x", count: 2 },
    { sku: "y", count: 3 },
  ],
}));

const order = (orderId: string, from: string, to: string) => ({
  orderId,
  from,
  to,
});
const orderStatus = [
  order("o1", "created", "paid"),
  order("o2", "created", "paid"),
  order("o3", "created", "cancelled"),
  order("o1", "paid", "shipped"),
  order("o2", "paid", "shipped"),
  order("o1", "shipped", "delivered"),
  order("o4", "created", "paid"),
];

const account = [
  { accountId: "A1", direction: "in", amount: 60.27, balanceAfter: 60.27 },
  { accountId: "A1", direction: "out", amount: 0.02, balanceAfter: 60.25 },
  { accountId: "A2", direction: "out", amount: 100, balanceAfter: 900 },
  { accountId: "A2", direction: "in", amount: 250, balanceAfter: 1150 },
  { accountId: "A3", direction: "in", amount: 10, balanceAfter: 10 },
];

const wide = times(5, (i) => ({
  ...Object.fromEntries(
    times(45, (k) => [`m${String(k).padStart(2, "0")}`, k + i]),
  ),
  zz_status: "ok",
}));

export const BUSINESS = {
  payment,
  refund,
  quiz,
  level,
  api,
  drift,
  quota,
  shipment,
  job,
  orderStatus,
  account,
  wide,
} as const;

export const recordedAt = (index: number, rows: number, apart = 60_000) =>
  REPORT.to - (rows - index) * apart;

/** Records an event's rows, one minute apart, the last one the newest. */
export function recordEvents(
  db: DatabaseSync,
  name: string,
  rows: readonly BusinessRow[],
  apart = 60_000,
) {
  const { id } = db
    .prepare("SELECT max(id) + 1 AS id FROM event_names")
    .get() as { id: number };
  db.prepare("INSERT INTO event_names(id,site_pk,name) VALUES (?,1,?)").run(
    id,
    name,
  );
  const insert = db.prepare(`INSERT INTO events(
    site_pk, event_name_id, event_id, occurred_at, received_at, source,
    properties_json, node_count, payload_bytes
  ) VALUES (1, ?, ?, ?, ?, 'server', ?, 12, ?)`);
  for (const [index, row] of rows.entries()) {
    const at = recordedAt(index, rows.length, apart);
    const json = JSON.stringify(row);
    insert.run(id, `${name}-${index}`, at, at, json, json.length);
  }
}

/** The fields of these rows as the page lists them. */
export function fieldsOf(rows: readonly BusinessRow[]): GuidedField[] {
  const seen = new Map<string, Map<unknown, number>>();
  // The elements of a list are counted by record, and their values not listed.
  const listed = new Map<string, Set<BusinessRow>>();
  let row: BusinessRow;
  const walk = (value: unknown, path: string) => {
    if (Array.isArray(value))
      return value.forEach((item) => walk(item, path + "/*"));
    if (value && typeof value === "object")
      return Object.entries(value).forEach(([key, item]) =>
        walk(item, `${path}/${key}`),
      );
    if (value === null || value === undefined) return;
    if (path.includes("/*"))
      listed.set(path, (listed.get(path) ?? new Set()).add(row));
    const counts = seen.get(path) ?? new Map<unknown, number>();
    seen.set(path, counts.set(value, (counts.get(value) ?? 0) + 1));
  };
  for (row of rows) walk(row, "");
  return [...seen].map(([path, counts]) => {
    const values = [...counts]
      .map(([value, events]) => ({ value: value as string, events }))
      .sort((a, b) => b.events - a.events || (a.value < b.value ? -1 : 1));
    const types = new Set(values.map(({ value }) => typeof value));
    const records = listed.get(path)?.size;
    if (records || types.size > 1) {
      const all = values.reduce((sum, { events }) => sum + events, 0);
      const numbers = values.reduce(
        (sum, { value, events }) =>
          sum + (typeof value === "number" ? events : 0),
        0,
      );
      return {
        path,
        valueType: typeof values[0]!.value as GuidedField["valueType"],
        events: records ?? Math.max(numbers, all - numbers),
        values: [],
        moreValues: false,
        ...(types.size > 1
          ? { mixed: true, numbers, others: all - numbers }
          : {}),
      };
    }
    return {
      path,
      valueType: typeof values[0]!.value as GuidedField["valueType"],
      events: values.reduce((sum, { events }) => sum + events, 0),
      values: values.slice(0, 20),
      moreValues: values.length > 20,
      distinct: values.length,
    };
  });
}

/** The same rows under names that say nothing. */
export function renamed(
  rows: readonly BusinessRow[],
  names: Readonly<Record<string, string>>,
): BusinessRow[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [names[key] ?? key, value]),
    ),
  );
}

export type Shown = Readonly<Record<string, unknown>>;

/** What a card shows once read from the database and calculated. Numbers are
 * numbers; a value a record left out reads as "missing" or "null". */
export async function shownRows(
  env: Env,
  config: DashboardConfigV2,
  title: string,
): Promise<Shown[]> {
  const card = config.cards.find((item) => item.title === title);
  if (!card)
    throw new Error(
      `No card "${title}" among: ${config.cards.map((item) => item.title).join(" | ")}`,
    );
  const read = (await readProjectPresetCard(env, config, card)) as unknown as {
    status: string;
    queries: { current: TypedDataset }[];
  };
  if (read.status !== "ok" && read.status !== "partial")
    throw new Error(`${title}: ${JSON.stringify(read).slice(0, 600)}`);
  let datasets: readonly TypedDataset[] = read.queries.map(
    ({ current }) => current,
  );
  if (card.transforms.length) {
    const { current } = executeCanvasCardTransforms(
      datasets,
      [],
      card.transforms,
    );
    if (current.issues.length)
      throw new Error(`${title}: ${JSON.stringify(current.issues)}`);
    datasets = current.datasets;
  }
  // A number may have its days beside it, which are not what it says.
  const shown =
    card.visualization.mode === "preset"
      ? card.visualization.bindings.value?.[0]?.datasetId
      : undefined;
  const last = datasets.find(({ id }) => id === shown) ?? datasets.at(-1)!;
  const measures = new Set(
    last.columns.filter(({ role }) => role === "measure").map(({ id }) => id),
  );
  return last.rows.map(({ values }) =>
    Object.fromEntries(
      Object.entries(values).map(([id, cell]) => [
        id,
        cell.kind !== "value"
          ? cell.kind
          : measures.has(id)
            ? Number(cell.value)
            : cell.value,
      ]),
    ),
  );
}

export function tally<T>(
  rows: readonly T[],
  key: (row: T) => unknown,
): Record<string, T[]> {
  const groups: Record<string, T[]> = {};
  for (const row of rows) (groups[String(key(row))] ??= []).push(row);
  return groups;
}

import type { BufferedAiRequest, RequestDimensions } from "./protocol";

export type Totals = [
  requests: number,
  bytes: number,
  bytesCount: number,
  duration: number,
  durationCount: number,
];
export interface GroupedAiRequest {
  path: string;
  dimensions: RequestDimensions;
  totals: Totals;
}

export interface RequestBlock extends RequestDimensions {
  prefix: string;
  min: string | null;
  max: string | null;
  paths: string | null;
  totals: Totals;
}

const encoder = new TextEncoder();
const maxPaths = 128;
const maxJsonBytes = 16 * 1024;

export function addTotals(target: Totals, values: Totals): void {
  target[0] += values[0];
  target[1] += values[1];
  target[2] += values[2];
  target[3] += values[3];
  target[4] += values[4];
}

type PathTotals = { path: string; utf8: Uint8Array; totals: Totals };
function comparePaths(a: PathTotals, b: PathTotals): number {
  for (let index = 0; index < Math.min(a.utf8.length, b.utf8.length); index++) {
    const order = a.utf8[index]! - b.utf8[index]!;
    if (order) return order;
  }
  return a.utf8.length - b.utf8.length;
}

function directoryPrefix(first: string, last: string): string {
  let length = 0;
  let slash = 0;
  while (length < first.length && first[length] === last[length]) {
    if (first[length] === "/") slash = length + 1;
    length++;
  }
  return slash >= 4 ? first.slice(0, slash) : "";
}

function encode(
  dimensions: RequestDimensions,
  rows: PathTotals[],
  blocks: RequestBlock[],
): void {
  const first = rows[0]!.path;
  if (rows.length === 1) {
    blocks.push({
      ...dimensions,
      prefix: first,
      min: null,
      max: null,
      paths: null,
      totals: rows[0]!.totals,
    });
    return;
  }
  const last = rows[rows.length - 1]!.path;
  const prefix = directoryPrefix(first, last);
  const paths = JSON.stringify(
    Object.fromEntries(
      rows.map(({ path, totals }) => [path.slice(prefix.length), totals]),
    ),
  );
  if (encoder.encode(paths).length > maxJsonBytes) {
    const middle = Math.floor(rows.length / 2);
    encode(dimensions, rows.slice(0, middle), blocks);
    encode(dimensions, rows.slice(middle), blocks);
    return;
  }
  const totals: Totals = [0, 0, 0, 0, 0];
  for (const row of rows) addTotals(totals, row.totals);
  blocks.push({
    ...dimensions,
    prefix,
    min: rows.length >= 64 ? first : null,
    max: rows.length >= 64 ? last : null,
    paths,
    totals,
  });
}

export function encodeRequestBlocks(
  requests: readonly BufferedAiRequest[],
): RequestBlock[] {
  return encodeGroupedRequestBlocks(
    requests.map(({ path, responseBytes, durationMs, ...dimensions }) => ({
      path,
      dimensions,
      totals: [
        1,
        responseBytes ?? 0,
        responseBytes === null ? 0 : 1,
        durationMs ?? 0,
        durationMs === null ? 0 : 1,
      ],
    })),
  );
}

export function encodeGroupedRequestBlocks(
  requests: readonly GroupedAiRequest[],
): RequestBlock[] {
  const groups = new Map<
    string,
    { dimensions: RequestDimensions; paths: Map<string, Totals> }
  >();
  for (const { path, dimensions, totals: values } of requests) {
    const key = JSON.stringify(dimensions);
    let group = groups.get(key);
    if (!group) {
      group = { dimensions, paths: new Map() };
      groups.set(key, group);
    }
    let totals = group.paths.get(path);
    if (!totals) {
      totals = [0, 0, 0, 0, 0];
      group.paths.set(path, totals);
    }
    addTotals(totals, values);
  }

  const blocks: RequestBlock[] = [];
  for (const { dimensions, paths } of groups.values()) {
    const sorted = Array.from(paths, ([path, totals]) => ({
      path,
      utf8: encoder.encode(path),
      totals,
    })).sort(comparePaths);
    for (let index = 0; index < sorted.length; index += maxPaths)
      encode(dimensions, sorted.slice(index, index + maxPaths), blocks);
  }
  return blocks;
}

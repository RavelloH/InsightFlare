// Looks up help in a catalogue that an interface has built from what it can
// really do. Pure: no transport, database or model.

import { textMatchesSearch } from "@/lib/agent/skills/registry";

export type HelpDetail = "brief" | "full" | "schema";

export interface KnowledgeRef {
  topic: string;
  item?: string;
}

export interface KnowledgeEntry {
  id: string;
  summary: string;
  aliases?: readonly string[];
  /** What detail=full adds, or the whole text of a short entry. */
  text?: () => string;
  /** What detail=schema returns; `text` without it. */
  schema?: () => unknown;
  related?: readonly KnowledgeRef[];
}

export interface KnowledgeTopic extends KnowledgeEntry {
  items?: readonly KnowledgeEntry[];
}

export interface HelpRequest {
  topic?: string;
  item?: string;
  search?: string;
  detail?: HelpDetail;
  limit?: number;
  cursor?: string;
}

export const HELP_LIMIT = 20;
export const HELP_MAX_LIMIT = 50;

const normalize = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");

const named = (entry: KnowledgeEntry, name: string) =>
  [entry.id, ...(entry.aliases ?? [])].some(
    (candidate) => normalize(candidate) === normalize(name),
  );

const matches = (entry: KnowledgeEntry, search: string) =>
  textMatchesSearch(
    [entry.id, entry.summary, ...(entry.aliases ?? [])],
    search,
  );

function page<T>(rows: readonly T[], { limit, cursor }: HelpRequest) {
  const size = Math.min(
    Math.max(1, Math.trunc(limit ?? HELP_LIMIT) || HELP_LIMIT),
    HELP_MAX_LIMIT,
  );
  const from = Math.max(0, Math.trunc(Number(cursor ?? 0)) || 0);
  const to = from + size;
  return {
    rows: rows.slice(from, to),
    ...(to < rows.length ? { nextCursor: String(to) } : {}),
  };
}

const lineOf = (topic: string, entry: KnowledgeEntry, item = true) => ({
  ...(item ? { topic, item: entry.id } : { topic: entry.id }),
  summary: entry.summary,
});

function body(entry: KnowledgeEntry, detail: HelpDetail) {
  if (detail === "schema" && entry.schema) return { schema: entry.schema() };
  return entry.text ? { text: entry.text() } : {};
}

const invalid = (
  catalogue: readonly KnowledgeTopic[],
  given: string,
  within?: KnowledgeTopic,
) => {
  const rows = within?.items ?? catalogue;
  const close = rows.filter((entry) => matches(entry, given));
  return {
    error: "invalid_topic" as const,
    message: `There is no help for "${within ? `${within.id}/` : ""}${given}".`,
    suggestions: (close.length > 0 ? close : rows)
      .slice(0, 8)
      .map(({ id }) => (within ? `${within.id}/${id}` : id)),
  };
};

export function lookupHelp(
  catalogue: readonly KnowledgeTopic[],
  request: HelpRequest,
) {
  const { topic, item, search } = request;
  const detail = request.detail ?? "brief";
  if (!topic) {
    if (!search) return { topics: catalogue.map((x) => lineOf("", x, false)) };
    const found = catalogue.flatMap((entry) => [
      ...(matches(entry, search) ? [lineOf("", entry, false)] : []),
      ...(entry.items ?? [])
        .filter((x) => matches(x, search))
        .map((x) => lineOf(entry.id, x)),
    ]);
    const { rows, ...rest } = page(found, request);
    return { results: rows, ...rest };
  }
  const entry = catalogue.find((x) => named(x, topic));
  if (!entry) return invalid(catalogue, topic);
  if (item) {
    const found = entry.items?.find((x) => named(x, item));
    if (!found) return invalid(catalogue, item, entry);
    return {
      topic: entry.id,
      item: found.id,
      summary: found.summary,
      ...body(found, detail),
      ...(found.related ? { related: found.related } : {}),
    };
  }
  const items = (entry.items ?? []).filter(
    (x) => !search || matches(x, search),
  );
  const { rows, ...rest } = page(items, request);
  return {
    topic: entry.id,
    summary: entry.summary,
    ...(search ? {} : body(entry, detail)),
    ...(entry.items
      ? { items: rows.map((x) => lineOf(entry.id, x)), ...rest }
      : {}),
    ...(entry.related ? { related: entry.related } : {}),
  };
}

export type HelpResponse = ReturnType<typeof lookupHelp>;

const ref = ({ topic, item }: KnowledgeRef) =>
  item ? `${topic}/${item}` : topic;

/** As a model reads it: lines instead of JSON, which costs less. */
export function printHelp(response: HelpResponse): string {
  if ("error" in response)
    return `Error: ${response.message} Try: ${response.suggestions.join(", ")}.`;
  const rows =
    "topics" in response
      ? response.topics
      : "results" in response
        ? response.results
        : "items" in response
          ? response.items
          : undefined;
  const lines: string[] = [];
  if ("text" in response && response.text) lines.push(response.text);
  if ("schema" in response) lines.push(JSON.stringify(response.schema));
  if (rows)
    lines.push(
      ...(rows.length > 0
        ? rows.map((row) => `${ref(row)} — ${row.summary}`)
        : ["Nothing found. Without arguments this lists the topics."]),
    );
  if ("nextCursor" in response && response.nextCursor)
    lines.push(`More with cursor "${response.nextCursor}".`);
  if ("related" in response && response.related)
    lines.push(`See also: ${response.related.map(ref).join(", ")}.`);
  return lines.join("\n");
}

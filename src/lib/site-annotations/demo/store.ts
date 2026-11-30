import type {
  AnnotationInput,
  AnnotationListOptions,
  AnnotationPatch,
  createSiteAnnotationsStore,
  SiteAnnotation,
} from "@/lib/edge/sites/annotations-store";

import { DEMO_ANNOTATION_SEEDS } from "./seeds";
const MAX_SITE_ANNOTATIONS = 1000;
let seedReferenceTime: number | undefined;
const sites = new Map<string, Map<string, SiteAnnotation>>();

function rowsForSite(siteId: string) {
  let rows = sites.get(siteId);
  if (!rows) {
    rows = new Map();
    // Minute-aligned reference time keeps the relative scenarios stable in
    // one demo session and avoids future timestamps.
    const now = (seedReferenceTime ??=
      Math.floor(Date.now() / 60_000) * 60_000);
    const examples = DEMO_ANNOTATION_SEEDS[siteId] ?? [];
    for (const [
      index,
      [title, description, minutesAgo],
    ] of examples.entries()) {
      const occurredAt = now - minutesAgo * 60_000;
      const id = siteId + "-annotation-" + (index + 1);
      rows.set(id, {
        id,
        siteId,
        title,
        description,
        occurredAt,
        createdAt: Math.floor(occurredAt / 1000),
        updatedAt: Math.floor(occurredAt / 1000),
      });
    }
    sites.set(siteId, rows);
  }
  return rows;
}

/** Isolate-local demo only. No D1 writes and no production credentials. */
export function createDemoAnnotationsStore(): ReturnType<
  typeof createSiteAnnotationsStore
> {
  return {
    async list(siteId: string, options: AnnotationListOptions) {
      const { from, to, cursor, limit } = options;
      const rows = [...rowsForSite(siteId).values()]
        .filter(
          (row) =>
            (from === undefined || row.occurredAt >= from) &&
            (to === undefined || row.occurredAt < to) &&
            (!cursor ||
              row.occurredAt < cursor.occurredAt ||
              (row.occurredAt === cursor.occurredAt && row.id < cursor.id)),
        )
        .sort(
          (a, b) =>
            b.occurredAt - a.occurredAt ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        );
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        next:
          rows.length > limit && last
            ? { id: last.id, occurredAt: last.occurredAt }
            : null,
      };
    },
    async get(siteId, id) {
      return rowsForSite(siteId).get(id) ?? null;
    },
    async create(
      siteId: string,
      input: AnnotationInput,
      _actorId: string | null,
    ) {
      const rows = rowsForSite(siteId);
      if (rows.size >= MAX_SITE_ANNOTATIONS)
        throw new RangeError("Demo annotation capacity reached");
      const now = Math.floor(Date.now() / 1000);
      const row = {
        id: crypto.randomUUID(),
        siteId,
        title: input.title.trim(),
        description: input.description ?? "",
        occurredAt: input.occurredAt,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async patch(siteId: string, id: string, input: AnnotationPatch) {
      const rows = rowsForSite(siteId);
      const row = rows.get(id);
      if (!row) return null;
      const updated = {
        ...row,
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(input.occurredAt !== undefined
          ? { occurredAt: input.occurredAt }
          : {}),
        updatedAt: Math.floor(Date.now() / 1000),
      };
      rows.set(id, updated);
      return updated;
    },
    async remove(siteId, id) {
      return rowsForSite(siteId).delete(id);
    },
  };
}

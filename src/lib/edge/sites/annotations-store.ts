import {
  and,
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  deleteFrom,
  eq,
  filter,
  gte,
  insert,
  limit,
  lt,
  or,
  param,
  project,
  scan,
  schema,
  sort,
  update,
} from "@/lib/db";

export interface SiteAnnotation {
  readonly id: string;
  readonly siteId: string;
  readonly occurredAt: number;
  readonly title: string;
  readonly description: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AnnotationCursor {
  readonly occurredAt: number;
  readonly id: string;
}

export interface AnnotationListOptions {
  readonly from?: number;
  readonly to?: number;
  readonly limit: number;
  readonly cursor?: AnnotationCursor;
}

export interface AnnotationInput {
  readonly occurredAt: number;
  readonly title: string;
  readonly description?: string;
}

export interface AnnotationPatch {
  readonly occurredAt?: number;
  readonly title?: string;
  readonly description?: string;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function validatePatch(input: AnnotationPatch): void {
  if (
    (input.occurredAt !== undefined && !validTimestamp(input.occurredAt)) ||
    (input.title !== undefined &&
      (input.title.trim().length === 0 ||
        Array.from(input.title.trim()).length > 120)) ||
    (input.description !== undefined &&
      Array.from(input.description).length > 2000)
  ) {
    throw new RangeError("Invalid annotation input");
  }
}

function annotationProjection() {
  const rows = scan(schema.annotations);
  return project(rows, {
    id: rows.columns.id,
    siteId: rows.columns.site_id,
    occurredAt: rows.columns.occurred_at,
    title: rows.columns.title,
    description: rows.columns.description,
    createdAt: rows.columns.created_at,
    updatedAt: rows.columns.updated_at,
  });
}

export function annotationCreateStatement(
  row: SiteAnnotation,
  actorId: string | null,
) {
  validatePatch(row);
  const now = row.createdAt;
  return compileD1Mutation(
    insert(schema.annotations, {
      id: row.id,
      site_id: row.siteId,
      occurred_at: row.occurredAt,
      title: row.title,
      description: row.description,
      created_by_user_id: actorId,
      created_at: now,
      updated_at: now,
    }),
    { tag: "annotations.create" },
  );
}

/** Storage only: callers must authorize the site and operation before access. */
export function createSiteAnnotationsStore(database: D1Database) {
  const client = createD1DatabaseClient(database);

  async function get(
    siteId: string,
    id: string,
  ): Promise<SiteAnnotation | null> {
    const rows = annotationProjection();
    const matching = filter(
      rows,
      and(
        eq(rows.columns.siteId, param(siteId)),
        eq(rows.columns.id, param(id)),
      ),
    );
    return client.first(
      compileD1Query(limit(matching, 1), { tag: "annotations.get" }),
    );
  }

  async function list(siteId: string, options: AnnotationListOptions) {
    const { from, to, cursor, limit: pageSize } = options;
    if (
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 200 ||
      (from !== undefined && !validTimestamp(from)) ||
      (to !== undefined && !validTimestamp(to)) ||
      (from !== undefined && to !== undefined && from >= to) ||
      (cursor !== undefined &&
        (!validTimestamp(cursor.occurredAt) || !cursor.id))
    ) {
      throw new RangeError("Invalid annotation page");
    }
    const rows = annotationProjection();
    let matching = filter(rows, eq(rows.columns.siteId, param(siteId)));
    if (from !== undefined) {
      matching = filter(
        matching,
        gte(matching.columns.occurredAt, param(from)),
      );
    }
    if (to !== undefined) {
      matching = filter(matching, lt(matching.columns.occurredAt, param(to)));
    }
    if (cursor) {
      matching = filter(
        matching,
        or(
          lt(matching.columns.occurredAt, param(cursor.occurredAt)),
          and(
            eq(matching.columns.occurredAt, param(cursor.occurredAt)),
            lt(matching.columns.id, param(cursor.id)),
          ),
        ),
      );
    }
    const result = await client.all(
      compileD1Query(
        limit(
          sort(matching, [
            { expression: matching.columns.occurredAt, direction: "DESC" },
            { expression: matching.columns.id, direction: "DESC" },
          ]),
          pageSize + 1,
        ),
        { tag: "annotations.list" },
      ),
    );
    const items: SiteAnnotation[] = result.results.slice(0, pageSize);
    const last = items.at(-1);
    return {
      items,
      next:
        result.results.length > pageSize && last
          ? { occurredAt: last.occurredAt, id: last.id }
          : null,
    };
  }

  async function create(
    siteId: string,
    input: AnnotationInput,
    actorId: string | null,
  ): Promise<SiteAnnotation> {
    validatePatch(input);
    const id = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const row: SiteAnnotation = {
      id,
      siteId,
      occurredAt: input.occurredAt,
      title: input.title.trim(),
      description: input.description ?? "",
      createdAt: now,
      updatedAt: now,
    };
    await client.run(annotationCreateStatement(row, actorId));
    return row;
  }

  async function patch(
    siteId: string,
    id: string,
    input: AnnotationPatch,
    expected?: SiteAnnotation,
  ): Promise<SiteAnnotation | null> {
    validatePatch(input);
    if (
      input.title === undefined &&
      input.description === undefined &&
      input.occurredAt === undefined
    ) {
      return get(siteId, id);
    }
    const result = await client.run(
      compileD1Mutation(
        update(schema.annotations, (columns) => ({
          set: {
            ...(input.title !== undefined ? { title: input.title.trim() } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
            ...(input.occurredAt !== undefined
              ? { occurred_at: input.occurredAt }
              : {}),
            updated_at: Math.floor(Date.now() / 1000),
          },
          where: and(
            eq(columns.site_id, param(siteId)),
            eq(columns.id, param(id)),
            ...(expected
              ? [
                  eq(columns.occurred_at, param(expected.occurredAt)),
                  eq(columns.title, param(expected.title)),
                  eq(columns.description, param(expected.description)),
                  eq(columns.updated_at, param(expected.updatedAt)),
                ]
              : []),
          ),
        })),
        { tag: "annotations.update" },
      ),
    );
    return result.meta.changes > 0 ? get(siteId, id) : null;
  }

  async function remove(
    siteId: string,
    id: string,
    expected?: SiteAnnotation,
  ): Promise<boolean> {
    const result = await client.run(
      compileD1Mutation(
        deleteFrom(schema.annotations, (columns) =>
          and(
            eq(columns.site_id, param(siteId)),
            eq(columns.id, param(id)),
            ...(expected
              ? [
                  eq(columns.occurred_at, param(expected.occurredAt)),
                  eq(columns.title, param(expected.title)),
                  eq(columns.description, param(expected.description)),
                  eq(columns.updated_at, param(expected.updatedAt)),
                ]
              : []),
          ),
        ),
        { tag: "annotations.delete" },
      ),
    );
    return result.meta.changes > 0;
  }

  return { get, list, create, patch, remove };
}

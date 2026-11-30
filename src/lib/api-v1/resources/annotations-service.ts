import type {
  ApiV1ApplicationOperationMap,
  ApiV1ApplicationOutcome,
} from "@/lib/api-v1/application/registry";
import {
  createSiteAnnotationsStore,
  type SiteAnnotation,
} from "@/lib/edge/sites/annotations-store";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  InvalidCursorError,
  pageResponse,
  paginationBinding,
} from "@/lib/pagination";

export type AnnotationOperation = Extract<
  keyof ApiV1ApplicationOperationMap,
  `annotations.${string}`
>;
type AnnotationOutcome = ApiV1ApplicationOutcome<
  unknown,
  "not_found" | "invalid_input" | "invalid_cursor" | "internal_error"
>;
function ok(value: unknown): AnnotationOutcome {
  return { ok: true, value };
}
function failed(
  code: "not_found" | "invalid_input" | "invalid_cursor" | "internal_error",
): AnnotationOutcome {
  return { ok: false, error: { code } };
}

/** Caller must authorize the site and read/write operation before invoking. */
export async function executeAuthorizedAnnotationOperation(
  env: Pick<Env, "DB" | "MAIN_SECRET" | "DAILY_SALT_SECRET">,
  access: {
    readonly siteId: string;
    readonly audience: readonly unknown[];
    readonly actorId?: string;
  },
  operation: AnnotationOperation,
  input: ApiV1ApplicationOperationMap[AnnotationOperation]["input"],
  store = createSiteAnnotationsStore(env.DB),
): Promise<AnnotationOutcome> {
  const toResource = (row: SiteAnnotation) => ({
    ...row,
    createdAt: new Date(row.createdAt * 1000).toISOString(),
    updatedAt: new Date(row.updatedAt * 1000).toISOString(),
  });
  try {
    if (operation === "annotations.list") {
      const value =
        input as ApiV1ApplicationOperationMap["annotations.list"]["input"];
      const binding = await paginationBinding([
        "site-annotations-v1",
        access.audience,
        access.siteId,
        value.from,
        value.to,
      ]);
      const cursor = await decodePageCursor(
        env,
        binding,
        value.page.cursor,
        "annotations",
        (key) => {
          if (!key || typeof key !== "object" || Array.isArray(key))
            return null;
          const record = key as Record<string, unknown>;
          return hasExactKeys(record, ["occurredAt", "id"]) &&
            typeof record.occurredAt === "number" &&
            Number.isSafeInteger(record.occurredAt) &&
            record.occurredAt >= 0 &&
            typeof record.id === "string" &&
            record.id.length > 0
            ? { occurredAt: record.occurredAt, id: record.id }
            : null;
        },
      );
      const page = await store.list(access.siteId, {
        from: value.from,
        to: value.to,
        limit: value.page.limit,
        cursor: cursor ?? undefined,
      });
      return ok(
        pageResponse(
          page.items.map(toResource),
          value.page.limit,
          page.next ? await encodePageCursor(env, binding, page.next) : null,
        ),
      );
    }
    if (operation === "annotations.create") {
      const value =
        input as ApiV1ApplicationOperationMap["annotations.create"]["input"];
      return ok(
        toResource(
          await store.create(access.siteId, value, access.actorId ?? null),
        ),
      );
    }
    const value =
      input as ApiV1ApplicationOperationMap["annotations.get"]["input"];
    if (operation === "annotations.delete") {
      return (await store.remove(access.siteId, value.annotationId))
        ? ok(undefined)
        : failed("not_found");
    }
    const row =
      operation === "annotations.update"
        ? await store.patch(
            access.siteId,
            value.annotationId,
            input as ApiV1ApplicationOperationMap["annotations.update"]["input"],
          )
        : await store.get(access.siteId, value.annotationId);
    return row ? ok(toResource(row)) : failed("not_found");
  } catch (error) {
    if (error instanceof InvalidCursorError) return failed("invalid_cursor");
    if (error instanceof RangeError) return failed("invalid_input");
    return failed("internal_error");
  }
}

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";
// Worker isolates may generate randomness only within a request handler.
let demoCursorSecret: string | undefined;

/** Session and site authorization must already have been checked. */
export async function executePrivateAnnotationOperation(
  env: Env,
  siteId: string,
  userId: string,
  operation: AnnotationOperation,
  input: ApiV1ApplicationOperationMap[AnnotationOperation]["input"],
): Promise<AnnotationOutcome> {
  return executeAuthorizedAnnotationOperation(
    isDemoBuild
      ? { ...env, MAIN_SECRET: (demoCursorSecret ??= crypto.randomUUID()) }
      : env,
    { siteId, audience: ["private", userId], actorId: userId },
    operation,
    input,
    isDemoBuild
      ? (
          await import("@/lib/site-annotations/demo/store")
        ).createDemoAnnotationsStore()
      : undefined,
  );
}

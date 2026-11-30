import type { z } from "zod";

import {
  AnnotationResourcePageSchema,
  AnnotationResourceSchema,
  CreateAnnotationInputSchema,
  GetAnnotationInputSchema,
  ListAnnotationsInputSchema,
  UpdateAnnotationInputSchema,
} from "@/lib/api-v1/contract/resources";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

export type Annotation = z.infer<typeof AnnotationResourceSchema>;
export type AnnotationPage = z.infer<typeof AnnotationResourcePageSchema>;
export type CreateAnnotation = Omit<
  z.input<typeof CreateAnnotationInputSchema>,
  "siteId"
>;
export type UpdateAnnotation = Omit<
  z.input<typeof UpdateAnnotationInputSchema>,
  "siteId" | "annotationId"
>;
export type AnnotationPageInput = Omit<
  z.input<typeof ListAnnotationsInputSchema>,
  "siteId"
>;

export class AnnotationRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "AnnotationRequestError";
  }
}

function privatePath(
  siteId: string,
  annotationId?: string,
  query?: URLSearchParams,
): string {
  if (!siteId || siteId.startsWith("public:"))
    throw new Error("Private site required");
  const params = new URLSearchParams(query);
  params.set("siteId", siteId);
  return (
    "/api/private/annotations" +
    (annotationId ? "/" + encodeURIComponent(annotationId) : "") +
    "?" +
    params.toString()
  );
}

async function request(path: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: string };
    } | null;
    throw new AnnotationRequestError(
      response.status,
      body?.error?.code ?? "request_failed",
    );
  }
  if (response.status === 204) return undefined;
  const body = (await response.json()) as { data?: unknown };
  return body.data;
}

export async function listAnnotations(
  siteId: string,
  input: AnnotationPageInput = {},
  signal?: AbortSignal,
  transport?: PrivateReadTransport,
): Promise<AnnotationPage> {
  const parsed = ListAnnotationsInputSchema.parse({ ...input, siteId });
  if (!siteId || siteId.startsWith("public:"))
    throw new Error("Private site required");
  if (transport) {
    const envelope = await transport<{ data: unknown }>(
      "/api/private/annotations",
      {
        siteId,
        limit: parsed.page.limit,
        ...(parsed.from !== undefined ? { from: parsed.from } : {}),
        ...(parsed.to !== undefined ? { to: parsed.to } : {}),
        ...(parsed.page.cursor ? { cursor: parsed.page.cursor } : {}),
      },
      { signal },
    );
    return AnnotationResourcePageSchema.parse(envelope.data);
  }
  const query = new URLSearchParams({ limit: String(parsed.page.limit) });
  if (parsed.from !== undefined) query.set("from", String(parsed.from));
  if (parsed.to !== undefined) query.set("to", String(parsed.to));
  if (parsed.page.cursor) query.set("cursor", parsed.page.cursor);
  return AnnotationResourcePageSchema.parse(
    await request(privatePath(siteId, undefined, query), {
      method: "GET",
      signal,
    }),
  );
}
export async function createAnnotation(
  siteId: string,
  input: CreateAnnotation,
): Promise<Annotation> {
  const { siteId: id, ...body } = CreateAnnotationInputSchema.parse({
    ...input,
    siteId,
  });
  return AnnotationResourceSchema.parse(
    await request(privatePath(id), {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}
export async function updateAnnotation(
  siteId: string,
  annotationId: string,
  input: UpdateAnnotation,
): Promise<Annotation> {
  const {
    siteId: id,
    annotationId: aid,
    ...body
  } = UpdateAnnotationInputSchema.parse({ ...input, siteId, annotationId });
  return AnnotationResourceSchema.parse(
    await request(privatePath(id, aid), {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  );
}
export async function deleteAnnotation(
  siteId: string,
  annotationId: string,
): Promise<void> {
  const parsed = GetAnnotationInputSchema.parse({ siteId, annotationId });
  await request(privatePath(parsed.siteId, parsed.annotationId), {
    method: "DELETE",
  });
}

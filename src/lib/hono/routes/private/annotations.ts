import { type Context, Hono } from "hono";

import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  CreateAnnotationInputSchema,
  GetAnnotationInputSchema,
  ListAnnotationsInputSchema,
  UpdateAnnotationInputSchema,
} from "@/lib/api-v1/contract/resources";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import {
  type AnnotationOperation,
  executePrivateAnnotationOperation,
} from "@/lib/api-v1/resources/annotations-service";
import { resolvePrivateSiteMiddleware } from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";

export const privateAnnotationRoutes = new Hono<AppEnv>();

async function annotationRoute(c: Context<AppEnv>) {
  const request = c.req.raw;
  const site = c.get("privateSite");
  const session = c.get("session");
  if (!site || !session) throw new Error("private annotation access missing");
  const annotationId = c.req.param("annotationId");
  const method = request.method;
  const allow = annotationId ? "GET, PATCH, DELETE" : "GET, POST";
  if (!allow.split(", ").includes(method))
    return methodNotAllowed(request, allow);
  if (method !== "GET" && !site.canManage) {
    return jsonError(
      "missing_scope",
      "Annotation mutations require team owner or admin access",
      403,
      undefined,
      request,
    );
  }
  const invalid = () =>
    jsonError(
      "validation_failed",
      "Request validation failed",
      400,
      undefined,
      request,
    );
  const query = new URL(request.url).searchParams;
  const isList = method === "GET" && !annotationId;
  const keys = isList
    ? ["siteId", "from", "to", "limit", "cursor"]
    : ["siteId"];
  if (
    [...query.keys()].some(
      (key) =>
        !keys.includes(key) ||
        query.getAll(key).length !== 1 ||
        query.get(key)?.trim() === "",
    )
  )
    return invalid();
  let body: Record<string, unknown> = {};
  if (method === "POST" || method === "PATCH") {
    if (
      request.headers.has("content-encoding") ||
      request.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    ) {
      return jsonError(
        "unsupported_media_type",
        "Expected application/json",
        415,
        undefined,
        request,
      );
    }
    try {
      const value = await readBoundedJson(request);
      if (!value || typeof value !== "object" || Array.isArray(value))
        return invalid();
      body = value as Record<string, unknown>;
    } catch (error) {
      if (error instanceof Error && error.message === "body_too_large")
        return jsonError(
          "payload_too_large",
          "Request payload exceeds limit",
          413,
          undefined,
          request,
        );
      return invalid();
    }
  }
  const operation: AnnotationOperation = isList
    ? "annotations.list"
    : method === "POST"
      ? "annotations.create"
      : method === "PATCH"
        ? "annotations.update"
        : method === "DELETE"
          ? "annotations.delete"
          : "annotations.get";
  const schema = isList
    ? ListAnnotationsInputSchema
    : method === "POST"
      ? CreateAnnotationInputSchema
      : method === "PATCH"
        ? UpdateAnnotationInputSchema
        : GetAnnotationInputSchema;
  const parsed = schema.safeParse({
    ...body,
    siteId: site.id,
    ...(annotationId ? { annotationId } : {}),
    ...(isList
      ? {
          ...(query.has("from") ? { from: Number(query.get("from")) } : {}),
          ...(query.has("to") ? { to: Number(query.get("to")) } : {}),
          page: {
            ...(query.has("limit")
              ? { limit: Number(query.get("limit")) }
              : {}),
            ...(query.has("cursor") ? { cursor: query.get("cursor") } : {}),
          },
        }
      : {}),
  });
  if (!parsed.success) return invalid();
  const result = await executePrivateAnnotationOperation(
    c.env,
    site.id,
    session.userId,
    operation,
    parsed.data,
  );
  if (!result.ok) {
    if (result.error.code === "invalid_cursor")
      return jsonError(
        "invalid_cursor",
        "The pagination cursor is invalid",
        400,
        undefined,
        request,
      );
    if (result.error.code === "invalid_input") return invalid();
    if (result.error.code === "not_found")
      return jsonError(
        "resource_not_found",
        "Resource not found",
        404,
        undefined,
        request,
      );
    return jsonError(
      "internal_error",
      "An internal error occurred",
      500,
      undefined,
      request,
    );
  }
  if (method === "DELETE")
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "private, no-store" },
    });
  return jsonSuccess(result.value, {
    request,
    status: method === "POST" ? 201 : 200,
  });
}

privateAnnotationRoutes.all(
  "/",
  resolvePrivateSiteMiddleware(),
  annotationRoute,
);
privateAnnotationRoutes.all(
  "/:annotationId",
  resolvePrivateSiteMiddleware(),
  annotationRoute,
);

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ApiV1AnalyticsResponseMetaSchema,
  ApiV1ErrorEnvelopeSchema,
  ApiV1ResponseMetaSchema,
  apiV1SuccessEnvelopeSchema,
} from "@/lib/api-v1/contract/wire";
import {
  getRequestMeta,
  jsonError,
  jsonList,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
describe("API v1 wire helpers", () => {
  it("creates request metadata and list envelopes", async () => {
    const request = new Request("https://app.test/api");
    const metadata = getRequestMeta(request);
    expect(metadata.requestId).toEqual(expect.any(String));
    expect(metadata.generatedAt).toEqual(expect.any(String));
    expect(getRequestMeta(null).requestId).toBeUndefined();

    const response = jsonList(["one"], {
      request,
      status: 201,
      links: { next: "/api?page=2" },
      meta: { source: "test" },
    });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      data: ["one"],
      links: { next: "/api?page=2" },
      meta: { source: "test" },
    });
  });

  it("serializes error details and the Allow header", async () => {
    const request = new Request("https://app.test/api");
    const error = jsonError(
      "validation_failed",
      "Invalid request",
      400,
      { field: "goalId" },
      request,
      [{ path: "goalId", code: "required", message: "Required" }],
    );
    expect(error.status).toBe(400);
    await expect(error.json()).resolves.toMatchObject({
      error: {
        code: "validation_failed",
        details: { field: "goalId" },
        issues: [{ path: "goalId", code: "required" }],
      },
    });

    const method = methodNotAllowed(request, "POST");
    expect(method.status).toBe(405);
    expect(method.headers.get("Allow")).toBe("POST");
    expect(jsonSuccess({ ok: true }).status).toBe(200);
  });

  it("validates jsonError responses with and without details under ApiV1ErrorEnvelopeSchema while rejecting unknown keys", async () => {
    const request = new Request("https://app.test/api/v1/token");
    const withDetails = await jsonError(
      "missing_scope",
      "The API key lacks the required scope.",
      403,
      { requiredScope: "analytics:read" },
      request,
    ).json();
    const withoutDetails = await jsonError(
      "resource_not_found",
      "Resource not found.",
      404,
      undefined,
      request,
    ).json();

    expect(ApiV1ErrorEnvelopeSchema.safeParse(withDetails)).toMatchObject({
      success: true,
      data: {
        error: {
          code: "missing_scope",
          details: { requiredScope: "analytics:read" },
        },
        meta: {
          requestId: expect.any(String),
          generatedAt: expect.any(String),
        },
      },
    });
    expect(ApiV1ErrorEnvelopeSchema.safeParse(withoutDetails)).toMatchObject({
      success: true,
      data: {
        error: {
          code: "resource_not_found",
        },
        meta: {
          requestId: expect.any(String),
          generatedAt: expect.any(String),
        },
      },
    });

    expect(
      ApiV1ErrorEnvelopeSchema.safeParse({
        ...(withDetails as Record<string, unknown>),
        error: {
          ...((withDetails as { error: Record<string, unknown> }).error ?? {}),
          unexpected: true,
        },
      }).success,
    ).toBe(false);
    expect(
      ApiV1ErrorEnvelopeSchema.safeParse({
        ...(withoutDetails as Record<string, unknown>),
        meta: {
          ...((withoutDetails as { meta: Record<string, unknown> }).meta ?? {}),
          unexpected: true,
        },
      }).success,
    ).toBe(false);
  });

  it("validates jsonSuccess payloads with and without generatedAt while keeping analytics meta strict", async () => {
    const request = new Request("https://app.test/api/v1");
    const envelopeSchema = apiV1SuccessEnvelopeSchema(
      z.object({ ok: z.boolean() }).strict(),
    );

    const withGeneratedAt = await jsonSuccess({ ok: true }, { request }).json();
    const withoutGeneratedAt = await jsonSuccess(
      { ok: true },
      { request, includeGeneratedAt: false },
    ).json();

    expect(
      ApiV1ResponseMetaSchema.safeParse(
        (withGeneratedAt as { meta: unknown }).meta,
      ).success,
    ).toBe(true);
    expect(
      ApiV1ResponseMetaSchema.safeParse(
        (withoutGeneratedAt as { meta: unknown }).meta,
      ).success,
    ).toBe(true);
    expect(envelopeSchema.safeParse(withGeneratedAt).success).toBe(true);
    expect(envelopeSchema.safeParse(withoutGeneratedAt).success).toBe(true);

    expect(
      ApiV1ResponseMetaSchema.safeParse({
        requestId: "req-1",
        unexpected: "nope",
      }).success,
    ).toBe(false);

    expect(
      ApiV1AnalyticsResponseMetaSchema.safeParse({
        requestId: "req-1",
        timeRange: {
          from: "2026-08-01T00:00:00.000Z",
          to: "2026-08-02T00:00:00.000Z",
          timeZone: "UTC",
        },
        source: "raw",
        accuracy: "exact",
      }).success,
    ).toBe(false);
  });
});

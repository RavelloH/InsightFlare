import { afterEach, describe, expect, it, vi } from "vitest";

import { AnnotationResourcePageSchema } from "@/lib/api-v1/contract/resources";
import type { Env } from "@/lib/edge/types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("Demo annotation initialization", () => {
  it("does not generate randomness at module evaluation and reuses the request-initialized signing key", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.resetModules();
    const random = vi.spyOn(crypto, "randomUUID");
    random.mockImplementation(() => {
      throw new Error("Disallowed operation called within global scope");
    });
    const { executePrivateAnnotationOperation } =
      await import("@/lib/api-v1/resources/annotations-service");
    expect(random).not.toHaveBeenCalled();
    random.mockReturnValue("12345678-1234-4123-8123-123456789abc");
    const env = {} as Env;
    const siteId = "demo-site-001";
    const userId = "demo-user";
    const first = await executePrivateAnnotationOperation(
      env,
      siteId,
      userId,
      "annotations.list",
      { siteId, page: { limit: 1 } },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("Expected demo page");
    const page = AnnotationResourcePageSchema.parse(first.value);
    expect(page.items).toHaveLength(1);
    expect(page.pagination.nextCursor).toEqual(expect.any(String));
    const second = await executePrivateAnnotationOperation(
      env,
      siteId,
      userId,
      "annotations.list",
      { siteId, page: { limit: 1, cursor: page.pagination.nextCursor } },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("Expected next page");
    expect(
      AnnotationResourcePageSchema.parse(second.value).items[0].id,
    ).not.toBe(page.items[0].id);
    expect(random).toHaveBeenCalledTimes(1);
    expect(
      await executePrivateAnnotationOperation(
        env,
        siteId,
        "different-user",
        "annotations.list",
        { siteId, page: { limit: 1, cursor: page.pagination.nextCursor } },
      ),
    ).toEqual({ ok: false, error: { code: "invalid_cursor" } });
  });
});

import { describe, expect, it, vi } from "vitest";

import {
  AnalysisDefinitionReadCancelledError,
  type AnalysisDefinitionReader,
} from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  type AuthorizedExploreRequest,
  executeAuthorizedExplore,
} from "@/lib/api-v1/analytics/explore";
import { handleSiteExplore } from "@/lib/api-v1/analytics/site-list";
import {
  type SiteExploreQueryDto,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { OAuthPrincipal } from "@/lib/edge/auth/principal";

const current = {
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-15T00:00:00Z",
  timeZone: "UTC",
};
const visitRequest = {
  source: "visit",
  grain: "visit",
  dimensions: [],
  measures: [{ id: "views", operation: "metric", metric: "views" }],
  timeRange: { kind: "absolute", ...current },
} satisfies SiteExploreQueryDto;
const eventRequest = {
  source: "event",
  grain: "event",
  dimensions: [],
  measures: [{ id: "events", operation: "count", entity: "event" }],
  timeRange: { kind: "absolute", ...current },
} satisfies SiteExploreQueryDto;

function request(overrides: Partial<AuthorizedExploreRequest> = {}) {
  const execute = vi.fn<AuthorizedExploreRequest["executor"]["execute"]>();
  const options: AuthorizedExploreRequest = {
    input: visitRequest,
    context: siteQueryContext("s", "private-dashboard"),
    authorizationIdentity: ["fixture-grant"],
    filters: EMPTY_FILTER_DOCUMENT,
    secrets: { MAIN_SECRET: "fixture-secret" },
    executor: { execute },
    nowMs: Date.parse(current.to),
    ...overrides,
  };
  return { options, execute };
}

describe("Authorized Explore shared transport boundary", () => {
  it("never dispatches without an allowed operation, credential identity or permission to project a requested field", async () => {
    const { options, execute } = request();
    const { context } = options;
    for (const [requestOptions, capability] of [
      [
        {
          context: {
            ...context,
            policy: { ...context.policy, allowedOperations: new Set() },
          },
        },
        "explore",
      ],
      [{ authorizationIdentity: [] }, "explore"],
      [
        {
          context: {
            ...context,
            policy: { ...context.policy, allowedDetails: new Set() },
          },
          input: {
            ...eventRequest,
            dimensions: [
              {
                id: "hidden",
                field: {
                  kind: "property",
                  path: "/secret",
                  valueType: "string",
                },
              },
            ],
          },
        },
        "event.payload",
      ],
    ] satisfies [Partial<AuthorizedExploreRequest>, string][]) {
      await expect(
        executeAuthorizedExplore({ ...options, ...requestOptions }),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: "capability-denied", capability },
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed Event targets and unusable current or reference periods without dispatching", async () => {
    expect(
      SiteExploreQueryDtoSchema.safeParse({
        ...eventRequest,
        eventTargets: ["system:@unregistered"],
      }).success,
    ).toBe(false);
    const { options, execute } = request();
    for (const [input, path, code] of [
      [
        { ...eventRequest, eventTargets: ["system:"] },
        "eventTargets",
        "invalid_event_target",
      ],
      [
        {
          ...visitRequest,
          timeRange: { kind: "preset", preset: "today", timeZone: "UTC" },
        },
        "timeRange",
        "invalid_time_range",
      ],
      [
        {
          ...visitRequest,
          comparison: {
            referenceTimeRange: {
              ...current,
              from: current.to,
              to: current.from,
            },
          },
        },
        "comparison.referenceTimeRange",
        "invalid_time_range",
      ],
    ] satisfies [SiteExploreQueryDto, string, string][]) {
      await expect(
        executeAuthorizedExplore({ ...options, input }),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: "invalid-input", issues: [{ path, code }] },
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("enforces request deadlines before dispatch and discards dispatched work after abort", async () => {
    const { options, execute } = request();
    await expect(
      executeAuthorizedExplore({
        ...options,
        deadlineMs: 10,
        now: () => 10,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "deadline-exceeded" },
    });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      executeAuthorizedExplore({ ...options, signal: cancelled.signal }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "request-cancelled" },
    });
    expect(execute).not.toHaveBeenCalled();

    const inFlight = new AbortController();
    execute.mockImplementationOnce(async () => {
      inFlight.abort();
      return { ok: false, error: { kind: "deadline-exceeded" } };
    });
    await expect(
      executeAuthorizedExplore({ ...options, signal: inFlight.signal }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "request-cancelled" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("maps expected domain errors but leaves unexpected exceptions to the outer transport", async () => {
    const { options, execute } = request();
    const domain = { kind: "query-cost-exceeded", cost: 10_000 } as const;
    execute.mockRejectedValueOnce(new AnalyticsProviderDomainError(domain));
    await expect(executeAuthorizedExplore(options)).resolves.toEqual({
      ok: false,
      error: domain,
    });
    const failure = new Error("storage offline");
    execute.mockRejectedValueOnce(failure);
    await expect(executeAuthorizedExplore(options)).rejects.toBe(failure);
    await expect(
      executeAuthorizedExplore({
        ...options,
        deadlineMs: 10,
        now: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  });
});

describe("Public Explore HTTP handler", () => {
  const principal: OAuthPrincipal = {
    kind: "oauth",
    userId: "user",
    grantId: "grant",
    teamId: "team",
    scopes: ["analytics:read"],
    siteIds: ["s"],
  };
  const saved = { ...visitRequest, filter: { type: "saved", id: "filter" } };
  const makeRequest = (
    input: unknown = visitRequest,
    overrides: RequestInit = {},
  ) =>
    new Request("https://local.example/v1/sites/s/analytics/explore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      ...overrides,
    });
  async function failure(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }

  it("rejects unsupported HTTP methods, representations and malformed input before dispatch", async () => {
    const { options, execute } = request();
    const run = (req: Request) =>
      handleSiteExplore(req, principal, "s", options.executor, {});
    const wrongMethod = await run(
      makeRequest(visitRequest, { method: "GET", body: null }),
    );
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    await failure(wrongMethod, 405, "method_not_allowed");
    await failure(
      await run(
        makeRequest(visitRequest, {
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
          },
        }),
      ),
      415,
      "unsupported_media_type",
    );
    await failure(
      await run(
        makeRequest(visitRequest, {
          headers: { "content-type": "application/json", accept: "text/plain" },
        }),
      ),
      406,
      "not_acceptable",
    );
    await failure(
      await run(makeRequest(visitRequest, { body: "{" })),
      400,
      "validation_failed",
    );
    await failure(
      await run(makeRequest({ ...visitRequest, extra: true })),
      400,
      "validation_failed",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("hides unauthorized sites and does not disclose inaccessible saved or payload filters", async () => {
    const { options, execute } = request();
    const get = (
      input: unknown,
      actor = principal,
      site = "s",
      definitions?: AnalysisDefinitionReader,
    ) =>
      handleSiteExplore(
        makeRequest(input),
        actor,
        site,
        options.executor,
        {},
        definitions,
      );
    const analysisPrincipal = {
      ...principal,
      scopes: [...principal.scopes, "analysis:read"],
    };
    const resolveTeamVisibleSavedFilter =
      vi.fn<AnalysisDefinitionReader["resolveTeamVisibleSavedFilter"]>();
    const definitions = { resolveTeamVisibleSavedFilter };
    await failure(
      await get(visitRequest, principal, "other"),
      404,
      "resource_not_found",
    );
    await failure(
      await get(visitRequest, { ...principal, scopes: [] }),
      403,
      "missing_scope",
    );
    await failure(
      await get(saved, principal, "s", definitions),
      403,
      "missing_scope",
    );
    expect(resolveTeamVisibleSavedFilter).not.toHaveBeenCalled();
    resolveTeamVisibleSavedFilter.mockResolvedValueOnce(null);
    await failure(
      await get(saved, analysisPrincipal, "s", definitions),
      404,
      "resource_not_found",
    );
    await failure(
      await get({
        ...eventRequest,
        filter: {
          type: "dsl",
          expression: 'EVENT { $.payload("/private") exists } exists',
        },
      }),
      403,
      "missing_scope",
    );
    resolveTeamVisibleSavedFilter.mockRejectedValueOnce(
      new AnalysisDefinitionReadCancelledError(),
    );
    await failure(
      await get(saved, analysisPrincipal, "s", definitions),
      499,
      "request_cancelled",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves budget, timeout and unexpected storage failure response semantics", async () => {
    const { options, execute } = request();
    const run = () =>
      handleSiteExplore(makeRequest(), principal, "s", options.executor, {
        paginationSecrets: options.secrets,
        capturedAtMs: options.nowMs,
      });
    execute
      .mockResolvedValueOnce({
        ok: false,
        error: { kind: "query-cost-exceeded", cost: 10_000 },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { kind: "deadline-exceeded" },
      })
      .mockRejectedValueOnce(new Error("storage unavailable"));
    await failure(await run(), 422, "query_too_expensive");
    await failure(await run(), 504, "deadline_exceeded");
    await failure(await run(), 500, "internal_error");
    expect(execute).toHaveBeenCalledTimes(3);
  });
});

describe("Explore DTO incompatibility detection", () => {
  it("rejects colliding identifiers, undeclared sort, unbucketed time and continuation comparisons", () => {
    for (const [patch, issuePath] of [
      [
        {
          dimensions: [
            { id: "views", field: { kind: "visit", field: "pathname" } },
          ],
        },
        "measures",
      ],
      [{ sort: { id: "missing", direction: "asc" } }, "sort.id"],
      [
        {
          dimensions: [
            { id: "when", field: { kind: "visit", field: "visitedAt" } },
          ],
        },
        "interval",
      ],
      [
        {
          comparison: { referenceTimeRange: current },
          page: { cursor: "previous" },
        },
        "page.cursor",
      ],
    ] as const) {
      const result = SiteExploreQueryDtoSchema.safeParse({
        ...visitRequest,
        ...patch,
      });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected DTO rejection");
      expect(
        result.error.issues.map((issue) => issue.path.join(".")),
      ).toContain(issuePath);
    }
  });

  it("rejects event projections and counts at Visit grain instead of silently fanning out", () => {
    const result = SiteExploreQueryDtoSchema.safeParse({
      ...eventRequest,
      grain: "visit",
      dimensions: [
        {
          id: "score",
          field: { kind: "property", path: "/score", valueType: "number" },
        },
      ],
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected DTO rejection");
    expect(result.error.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining(["dimensions", "measures"]),
    );
  });
});

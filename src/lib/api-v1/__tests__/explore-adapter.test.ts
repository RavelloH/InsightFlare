import { describe, expect, it, vi } from "vitest";

import {
  AnalysisDefinitionReadCancelledError,
  type AnalysisDefinitionReader,
} from "@/lib/api-v1/analytics/analysis-definition-reader";
import {
  type AuthorizedExploreRequest,
  executeAuthorizedExplore,
  executePrivateVisitSubjectExplore,
} from "@/lib/api-v1/analytics/explore";
import { handleSiteExplore } from "@/lib/api-v1/analytics/site-list";
import {
  type SiteExploreQueryDto,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import { canvasScopedExploreResolver } from "@/lib/custom-dashboards/server/canvas-host";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  type SiteId,
  siteQueryContext,
  type TeamId,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import { createSemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import type { OAuthPrincipal } from "@/lib/edge/auth/principal";
import {
  analyticsFilterRegistry,
  attachSavedFilterScopePreference,
  parseFilterDsl,
  savedFilterScopePreferenceFromDocument,
} from "@/lib/filter-contract";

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

describe("Private authorized Visit subject adapter", () => {
  const selection = { type: "sites", siteIds: ["b", "a"] } as const;
  const siteIds = ["a", "b"] as const;
  const teamId = "team" as TeamId;
  const snapshot = createSemanticSubjectDomain({
    origin: "sites",
    teamId,
    siteIds: siteIds.map((id) => id as SiteId),
  });
  const denied = {
    ok: false,
    error: { kind: "capability-denied", capability: "explore" },
  };

  it("keeps the old entry point site-only and checks the private tenant and exact canonical membership before dispatch", async () => {
    const { options, execute } = request({
      context: teamQueryContext(teamId, "private-dashboard", siteIds),
    });
    await expect(executeAuthorizedExplore(options)).resolves.toEqual(denied);
    for (const invalid of [
      { context: teamQueryContext(teamId, "api-v1", siteIds), snapshot },
      {
        context: teamQueryContext("other", "private-dashboard", siteIds),
        snapshot,
      },
      {
        context: teamQueryContext(teamId, "private-dashboard", ["a"]),
        snapshot,
      },
      {
        context: teamQueryContext(teamId, "private-dashboard", ["b", "a"]),
        snapshot,
      },
      {
        context: options.context,
        snapshot: { ...snapshot, siteIds: [...snapshot.siteIds].reverse() },
      },
      { context: options.context, snapshot, authorizationIdentity: [] },
    ]) {
      await expect(
        executePrivateVisitSubjectExplore({ ...options, ...invalid }),
      ).resolves.toEqual(denied);
    }
    await expect(
      executePrivateVisitSubjectExplore({
        ...options,
        snapshot,
        input: eventRequest,
      }),
    ).resolves.toEqual({
      ok: false,
      error: { kind: "unsupported-operation", operation: "explore" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("separates denied team resolution from a verified empty team and preserves typed provider responses", async () => {
    const { options, execute } = request({
      context: teamQueryContext(teamId, "private-dashboard", []),
    });
    const emptyTeam = createSemanticSubjectDomain({
      origin: "team",
      teamId,
      siteIds: [],
    });
    const resolve = canvasScopedExploreResolver(
      async (source) =>
        source.type === "team" && source.teamId === teamId
          ? {
              ...options,
              snapshot: emptyTeam,
              identity: options.authorizationIdentity,
            }
          : null,
      options.nowMs,
    );
    expect(await resolve({ type: "team", teamId: "missing" })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    const authorized = await resolve({ type: "team", teamId });
    expect(authorized).not.toBeNull();
    const failure = {
      ok: false,
      error: {
        kind: "invalid-input",
        issues: [
          {
            path: "statistics",
            code: "unsupported_cross_site_visit_statistic",
          },
        ],
      },
    } as const;
    execute.mockResolvedValueOnce(failure);
    await expect(
      authorized?.execute(
        visitRequest,
        EMPTY_FILTER_DOCUMENT,
        new AbortController().signal,
      ),
    ).resolves.toEqual(failure);
    expect(execute).toHaveBeenCalledWith(
      "explore",
      expect.objectContaining({ context: options.context }),
      expect.objectContaining({ capturedAtMs: options.nowMs }),
    );
  });

  it("resolves an exact site set and keeps continuations bound to the same privately authorized subject", async () => {
    const { options, execute } = request({
      context: teamQueryContext(teamId, "private-dashboard", siteIds),
    });
    const read = canvasScopedExploreResolver(
      async () => ({
        ...options,
        snapshot,
        identity: options.authorizationIdentity,
      }),
      options.nowMs,
    );
    expect(await read({ type: "sites", siteIds: ["a", "c"] })).toBeNull();
    expect(await read({ type: "sites", siteIds: ["a", "a"] })).toBeNull();
    expect(await read({ type: "team", teamId })).toBeNull();
    const authorized = await read({
      ...selection,
      siteIds: [...selection.siteIds],
    });
    const reordered = await read({ type: "sites", siteIds: [...siteIds] });
    if (!authorized || !reordered)
      throw new Error("Expected a verified subject");
    expect(authorized.identity).toEqual(reordered.identity);
    expect(execute).not.toHaveBeenCalled();

    const providerPage = {
      ok: true,
      data: {
        source: "visit",
        columns: [],
        rows: [{ key: "", dimensions: {}, measures: { views: 4 } }],
        pagination: {
          limit: 1,
          returned: 1,
          hasMore: true,
          nextCursor: "provider-page",
        },
      },
      meta: {
        source: "raw",
        approximateVisitors: false,
        time: createQueryTime(
          Date.parse(current.from),
          Date.parse(current.to),
          current.timeZone,
          options.nowMs,
        ),
      },
    } as const;
    execute.mockResolvedValueOnce(providerPage);
    execute.mockResolvedValueOnce({
      ...providerPage,
      data: {
        ...providerPage.data,
        pagination: {
          ...providerPage.data.pagination,
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    const signal = new AbortController().signal;
    const first = await authorized.execute(
      { ...visitRequest, page: { limit: 1 } },
      EMPTY_FILTER_DOCUMENT,
      signal,
    );
    if (!first.ok || !first.data.pagination.nextCursor)
      throw new Error("Expected a verified continuation");
    const input = {
      ...visitRequest,
      page: { limit: 1, cursor: first.data.pagination.nextCursor },
    };
    await expect(
      reordered.execute(input, EMPTY_FILTER_DOCUMENT, signal),
    ).resolves.toMatchObject({
      ok: true,
      data: { pagination: { hasMore: false } },
    });
    expect(execute).toHaveBeenLastCalledWith(
      "explore",
      expect.objectContaining({
        context: options.context,
        page: { limit: 1, cursor: "provider-page" },
      }),
      expect.objectContaining({ capturedAtMs: options.nowMs }),
    );

    const subset = createSemanticSubjectDomain({
      origin: "team",
      teamId,
      siteIds: ["a" as SiteId],
    });
    await expect(
      executePrivateVisitSubjectExplore({
        ...options,
        input,
        snapshot: subset,
        context: teamQueryContext(teamId, "private-dashboard", subset.siteIds),
      }),
    ).resolves.toMatchObject({ ok: false, error: { kind: "invalid-cursor" } });
    expect(execute).toHaveBeenCalledTimes(2);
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

describe("Session and Visitor Explore boundary", () => {
  const input = (source: "session" | "visitor") =>
    ({
      source,
      grain: source,
      dimensions: [],
      measures: [
        {
          id: "n",
          operation: "metric",
          metric: source === "session" ? "sessions" : "visitors",
        },
      ],
      timeRange: { kind: "absolute", ...current },
    }) as SiteExploreQueryDto;
  const filtered = parseFilterDsl('page.path eq "/a"', analyticsFilterRegistry);
  const dispatched = async (
    source: "session" | "visitor",
    scope: SiteExploreQueryDto["scope"],
    filters = filtered,
  ) => {
    const { options, execute } = request();
    execute.mockResolvedValue({
      ok: false,
      error: { kind: "query-cost-exceeded", cost: 1 },
    });
    const result = await executeAuthorizedExplore({
      ...options,
      filters,
      input: { ...input(source), scope },
    });
    const sent = execute.mock.calls[0]?.[1] as
      { scopePreference?: string; filters?: typeof filtered } | undefined;
    return { result, scope: sent?.scopePreference, filters: sent?.filters };
  };

  it("widens an automatic filter scope to whole rows and refuses a narrower one", async () => {
    expect((await dispatched("session", undefined)).scope).toBe("session");
    expect((await dispatched("session", "visitor")).scope).toBe("visitor");
    expect((await dispatched("visitor", "auto")).scope).toBe("visitor");
    for (const [source, scope] of [
      ["session", "event"],
      ["visitor", "event"],
      ["visitor", "session"],
    ] as const) {
      const { result, scope: sent } = await dispatched(source, scope);
      expect(sent).toBeUndefined();
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: "invalid-input",
          issues: [{ path: "scope", code: "scope_narrower_than_rows" }],
        },
      });
    }
    // A scope saved with the filter counts as much as a requested one.
    const saved = (scope: "session" | "event") =>
      attachSavedFilterScopePreference(filtered, scope);
    expect((await dispatched("session", "auto", saved("session"))).scope).toBe(
      "session",
    );
    expect(
      (await dispatched("session", undefined, saved("event"))).result,
    ).toMatchObject({
      error: { issues: [{ path: "scope", code: "scope_narrower_than_rows" }] },
    });
    expect(
      (await dispatched("session", "visitor", saved("session"))).result,
    ).toMatchObject({
      error: { issues: [{ path: "scope", code: "scope_conflict" }] },
    });
    const unconditional = await dispatched(
      "visitor",
      undefined,
      attachSavedFilterScopePreference(EMPTY_FILTER_DOCUMENT, "event"),
    );
    expect(unconditional.scope).toBe("visitor");
    expect(
      savedFilterScopePreferenceFromDocument(unconditional.filters),
    ).toBeUndefined();
    // Without a condition the scope selects nothing.
    expect(
      (await dispatched("visitor", "event", EMPTY_FILTER_DOCUMENT)).scope,
    ).toBe("visitor");
  });

  it("needs the detail permission for every page or device it names", async () => {
    const { options, execute } = request();
    const { context } = options;
    await expect(
      executeAuthorizedExplore({
        ...options,
        context: {
          ...context,
          policy: { ...context.policy, allowedFilters: new Set() },
        },
        input: {
          ...input("session"),
          dimensions: [
            { id: "entry", field: { kind: "session", field: "entryPage" } },
          ],
        } as SiteExploreQueryDto,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "visit.context" },
    });
    expect(execute).not.toHaveBeenCalled();
  });
});

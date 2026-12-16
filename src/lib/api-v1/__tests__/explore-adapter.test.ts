import { describe, expect, it, vi } from "vitest";

import {
  type AuthorizedExploreRequest,
  executeAuthorizedExplore,
} from "@/lib/api-v1/analytics/explore";
import {
  type SiteExploreQueryDto,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";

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

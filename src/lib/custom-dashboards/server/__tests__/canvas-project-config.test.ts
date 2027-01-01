import { describe, expect, it, vi } from "vitest";

import {
  authorizeProjectCanvasEventFields,
  validateProjectCanvasConfig,
} from "@/lib/custom-dashboards/server/canvas-project-config";

const policy = {
  siteId: "site-a",
  eventKeys: ["custom:checkout"],
  revision: "project-rev-1",
};

function projectConfig(siteId = "site-a", eventKey = "custom:checkout") {
  return {
    version: 2,
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "metric", size: "cube" }] },
    cards: [
      {
        id: "metric",
        queries: [
          {
            kind: "explore",
            id: "event-count",
            source: { type: "site", siteId },
            context: { filterMode: "independent" },
            definition: {
              source: "event",
              grain: "event",
              eventTargets: [eventKey],
              measures: [{ id: "count", operation: "count", entity: "event" }],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "event-count", fieldId: "count" }] },
        },
      },
    ],
  };
}

describe("authenticated single-site Canvas", () => {
  const sitePolicy = {
    kind: "site",
    siteId: "site-a",
    revision: "snapshot",
  } as const;

  it("treats a tagged event as query input and applies cross-fact filters through the shared admission", async () => {
    const input = projectConfig("site-a", "custom:signup");
    input.cards[0]!.queries[0]!.context = {
      ...input.cards[0]!.queries[0]!.context,
      ...{ filterDsl: 'event.name eq "signup" AND page.path eq "/pricing"' },
    };
    await expect(
      validateProjectCanvasConfig(input, sitePolicy, async () => ["member"]),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      validateProjectCanvasConfig(input, sitePolicy, async () => null),
    ).resolves.toMatchObject({ ok: false });
  });

  it("admits the existing fixed Visit provider and rejects sources that escape the site", async () => {
    const original = projectConfig();
    const card = original.cards[0]!;
    const config = (source: object) => ({
      ...original,
      cards: [
        {
          ...card,
          queries: [
            {
              id: "event-count",
              kind: "fixed",
              source,
              context: { filterMode: "inherit" },
              definitionId: "traffic.views",
              shape: "scalar",
            },
          ],
          visualization: {
            ...card.visualization,
            bindings: {
              value: [{ datasetId: "event-count", fieldId: "value" }],
            },
          },
        },
      ],
    });
    const gate = async () => ["member"];
    await expect(
      validateProjectCanvasConfig(
        config({ type: "site", siteId: "site-a" }),
        sitePolicy,
        gate,
      ),
    ).resolves.toMatchObject({ ok: true });
    for (const source of [
      { type: "site", siteId: "site-b" },
      { type: "team", teamId: "team-a" },
      { type: "sites", siteIds: ["site-a"] },
    ])
      await expect(
        validateProjectCanvasConfig(config(source), sitePolicy, gate),
      ).resolves.toMatchObject({ ok: false });
  });
});

describe("project-scoped Canvas config harness", () => {
  it("accepts the exact event scope using the unchanged Canvas schema and runtime gate", async () => {
    const gate = vi.fn(async () => ["authorized-user", "site-a"]);
    const result = await validateProjectCanvasConfig(
      projectConfig(),
      policy,
      gate,
    );
    expect(result).toMatchObject({ ok: true, config: { version: 2 } });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0]).toEqual([
      expect.objectContaining({ kind: "explore", siteId: "site-a" }),
    ]);
  });

  it("cannot borrow another tenant, substitute a different event kind, or widen the current principal", async () => {
    const gate = vi.fn(async () => ["authorized-user"]);
    for (const value of [
      projectConfig("site-b"),
      projectConfig("site-a", "system:@purchase"),
      projectConfig("site-a", "custom:signup"),
    ])
      expect(
        await validateProjectCanvasConfig(value, policy, gate),
      ).toMatchObject({
        ok: false,
        issues: [{ path: ["cards", 0, "queries", 0], code: "host_denied" }],
      });
    expect(gate).not.toHaveBeenCalled();
    expect(
      await validateProjectCanvasConfig(
        projectConfig(),
        policy,
        async () => null,
      ),
    ).toMatchObject({ ok: false });
  });

  it("checks every nested condition against the requested fact before asking the principal to authorize it", async () => {
    const original = projectConfig();
    const event = original.cards[0]!.queries[0]!;
    const visit = {
      ...event,
      definition: {
        source: "visit",
        grain: "visit",
        measures: [{ id: "count", operation: "metric", metric: "views" }],
      },
    };
    const withQuery = (
      query: typeof event | typeof visit,
      filterDsl: string,
      scopePreference = "auto",
    ) => ({
      ...original,
      cards: [
        {
          ...original.cards[0]!,
          queries: [
            {
              ...query,
              context: { ...query.context, filterDsl, scopePreference },
            },
          ],
        },
      ],
    });
    const principal = vi.fn(async () => ["member:site-a"]);
    const checked = async (
      query: typeof event | typeof visit,
      filterDsl: string,
      allowVisit = false,
      scope = "auto",
    ) =>
      validateProjectCanvasConfig(
        withQuery(query, filterDsl, scope),
        { ...policy, allowVisit },
        principal,
      );
    await expect(
      checked(
        event,
        'event.key eq "custom:checkout" AND NOT (event.source eq "unknown" OR event.name eq "cancelled")',
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      checked(visit, 'page.path eq "/shop" OR NOT (geo.country eq "US")', true),
    ).resolves.toMatchObject({ ok: true });
    expect(principal).toHaveBeenCalledTimes(2);
    for (const result of [
      await checked(event, 'event.name eq "checkout" OR page.path eq "/shop"'),
      await checked(
        visit,
        'page.path eq "/shop" AND NOT (event.name eq "checkout")',
        true,
      ),
      await checked(visit, 'geo.country eq "US"', false),
      await checked(visit, 'geo.country eq "US"', true, "session"),
    ]) {
      expect(result).toMatchObject({
        ok: false,
        issues: [{ path: ["cards", 0, "queries", 0], code: "host_denied" }],
      });
    }
    expect(principal).toHaveBeenCalledTimes(2);
    const badDefaults = { ...original, defaults: { filterDsl: "(" } };
    await expect(
      validateProjectCanvasConfig(badDefaults, policy, principal),
    ).resolves.toMatchObject({
      ok: false,
      issues: [{ path: ["defaults", "filterDsl"], code: "invalid_filter" }],
    });
    expect(principal).toHaveBeenCalledTimes(2);
  });

  it("names the query that reads several sites or has a broken filter", async () => {
    const principal = vi.fn(async () => ["user"]);
    const check = (change: object) => {
      const config = projectConfig();
      const card = config.cards[0]!;
      return validateProjectCanvasConfig(
        {
          ...config,
          cards: [{ ...card, queries: [{ ...card.queries[0]!, ...change }] }],
        },
        policy,
        principal,
      );
    };
    const path = ["cards", 0, "queries", 0];
    await expect(
      check({ source: { type: "sites", siteIds: ["site-a", "site-b"] } }),
    ).resolves.toEqual({
      ok: false,
      issues: [{ path: [...path, "kind"], code: "host_denied" }],
    });
    await expect(
      check({ context: { filterMode: "independent", filterDsl: "(" } }),
    ).resolves.toEqual({
      ok: false,
      issues: [{ path: [...path, "context"], code: "invalid_filter" }],
    });
    expect(principal).not.toHaveBeenCalled();
  });

  it("checks each extra query even when the card does not display that query", async () => {
    const config = projectConfig();
    config.cards[0]!.queries.push({
      ...projectConfig("site-b").cards[0]!.queries[0]!,
      id: "hidden-operand",
    });
    expect(
      await validateProjectCanvasConfig(config, policy, async () => ["user"]),
    ).toMatchObject({
      ok: false,
      issues: [{ path: ["cards", 0, "queries", 1], code: "host_denied" }],
    });
  });

  it("rejects a retired V1 archive as an unknown field before authorizing the project host", async () => {
    const config = projectConfig();
    const gate = vi.fn(async () => ["user"]);
    for (const slots of [
      {},
      {
        extra: {
          type: null,
          bindingIds: ["stashed"],
          unprojected: [
            {
              id: "stashed",
              source: { type: "site", siteId: "site-b" },
              context: { filterMode: "independent" },
            },
          ],
        },
      },
    ]) {
      expect(
        await validateProjectCanvasConfig(
          {
            ...config,
            cards: [{ ...config.cards[0], legacy: { type: "metric", slots } }],
          },
          policy,
          gate,
        ),
      ).toEqual({
        ok: false,
        issues: [{ path: ["cards", 0], code: "invalid_config" }],
      });
    }
    expect(gate).not.toHaveBeenCalled();
  });

  it("uses the same scoped rule for field discovery and preserves the original principal gate", async () => {
    const gate = vi.fn(async () => ["user"]);
    expect(
      await authorizeProjectCanvasEventFields(
        policy,
        gate,
        "site-b",
        "custom:checkout",
      ),
    ).toBeNull();
    expect(
      await authorizeProjectCanvasEventFields(
        policy,
        gate,
        "site-a",
        "custom:other",
      ),
    ).toBeNull();
    expect(
      await authorizeProjectCanvasEventFields(
        policy,
        async () => null,
        "site-a",
        "custom:checkout",
      ),
    ).toBeNull();
    expect(
      await authorizeProjectCanvasEventFields(
        policy,
        gate,
        "site-a",
        "custom:checkout",
      ),
    ).toMatchObject([
      "user",
      "project-host-v1",
      "site-a",
      "project-rev-1",
      ["custom:checkout"],
      false,
    ]);
    expect(gate).toHaveBeenCalledTimes(1);
  });
});

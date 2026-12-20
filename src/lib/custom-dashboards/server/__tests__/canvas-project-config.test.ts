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

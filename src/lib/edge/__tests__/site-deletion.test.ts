import { describe, expect, it } from "vitest";

import { siteDeletionMutations } from "@/lib/edge/sites/site-deletion";

describe("typed site deletion statements", () => {
  it("keeps the legacy run order, tags, and one-site bindings", () => {
    const mutations = siteDeletionMutations("site-a");

    expect(mutations.map(({ tag }) => tag)).toEqual([
      "admin.sites.delete_config",
      "admin.sites.delete.event_property_value_catalog",
      "admin.sites.delete.event_property_definitions",
      "admin.sites.delete.event_property_paths",
      "admin.sites.delete.event_hourly_rollups",
      "admin.sites.delete.event_dirty_hours",
      "admin.sites.delete.event_hourly_aggregation_state",
      "admin.sites.delete.event_payload_indexes",
      "admin.sites.delete.revenue_conflicts",
      "admin.sites.delete.events",
      "admin.sites.delete.event_names",
      "admin.sites.delete_visits",
      "admin.sites.delete_hourly_rollups",
      "admin.sites.delete_hourly_aggregation_state",
      "admin.sites.delete",
    ]);
    expect(mutations.map(({ bindings }) => bindings)).toEqual([
      ["site:site-a"],
      ...Array.from({ length: 14 }, () => ["site-a"]),
    ]);
    expect(mutations[9]?.sql).toContain(" IN (SELECT ");
    expect(mutations.every(({ kind }) => kind === "mutation")).toBe(true);
  });
});

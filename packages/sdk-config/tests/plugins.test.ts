import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

describe("tracker plugin identifiers", () => {
  it("covers every browser producer named by the event registry", () => {
    const producers = systemEventRegistry.definitions.flatMap(
      ({ browserProducers }) => browserProducers ?? [],
    );
    expect(producers.length).toBeGreaterThan(0);
    for (const producer of producers)
      expect(TRACKER_FEATURES).toContain(producer);
  });
});

import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

import { OFFICIAL_ANALYSES } from "@/lib/custom-dashboards/presets/official-analyses";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";

import { buildDemoObservationEvents } from "./observation-events";
import type { DemoVisitFact } from "./types";

describe("Demo system observations", () => {
  it("are ones the SDK could have sent", () => {
    const targets = OFFICIAL_ANALYSES.flatMap(({ eventKeys }) => eventKeys).map(
      (key) => eventTargetFromKey(key)!,
    );
    const visits = Array.from(
      { length: 3000 },
      (_, index) =>
        ({
          visitId: "visit-" + index,
          startedAt: 1000,
          durationMs: 0,
        }) as DemoVisitFact,
    );
    const events = buildDemoObservationEvents(
      "site",
      visits,
      0,
      10_000,
      targets,
    ).filter((event) => event.system);
    const rejected = new Map<string, unknown>();
    for (const { eventName, properties } of events) {
      const definition = systemEventRegistry.get(eventName as "#404");
      if (!definition?.validate?.(properties as never, undefined as never))
        rejected.set(eventName, properties);
    }
    expect(events.length).toBeGreaterThan(0);
    expect(Object.fromEntries(rejected)).toEqual({});
  });
});

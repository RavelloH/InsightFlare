import { describe, expect, it } from "vitest";

import { createDemoCustomEventFacts } from "@/lib/demo/realtime/events-facts";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";

describe("demo event record timestamps", () => {
  it("uses integer milliseconds for strict list refresh", () => {
    const visit = {
      visitId: "v",
      eventType: "signup",
      startedAt: 1234.567,
      durationMs: 3000,
    } as DemoVisitFact;
    const [event] = createDemoCustomEventFacts([visit]);
    expect(event.occurredAt).toBe(2234);
    expect(event.receivedAt).toBe(2354);
    expect(Number.isSafeInteger(event.occurredAt)).toBe(true);
  });
});

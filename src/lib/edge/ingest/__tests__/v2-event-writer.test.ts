import { describe, expect, it } from "vitest";

import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";
import { LegacyEventWriter } from "@/lib/edge/ingest/v2/writers/event-writer";

describe("LogDO LegacyEventWriter", () => {
  it("uses the V1 structured event statement shape and preserves sequence", () => {
    const writer = new LegacyEventWriter();
    const record: LegacyEventRecord = {
      siteId: "site",
      visitId: "visit",
      eventId: "event",
      eventName: "click",
      eventDataJson: '{"button":"buy"}',
      occurredAt: 1_000,
      receivedAt: 2_345,
      sequence: 7,
      userId: "user",
      source: "browser",
      sessionId: null,
      visitorId: null,
    };
    const expanded = expandCustomEventDataJson(record.eventDataJson);
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const statements = writer.plan(record, {
      sitePk: 1,
      expanded: expanded.data,
      eventNameId: 10,
      keyIds: new Map(expanded.data.keys.map((key, i) => [key, i + 20])),
      pathIds: new Map(expanded.data.paths.map((path, i) => [path, i + 30])),
    });
    expect(writer.requiresParentVisit).toBe(true);
    expect(writer.estimate(record)).toBe(statements.length);
    expect(statements[0]?.tag).toBe("ingest.custom_events.insert");
    expect(statements[0]?.bindings?.[7]).toBe(7);
    expect(statements[0]?.bindings?.[11]).toBe(2);
    expect(statements.map((statement) => statement.tag)).toContain(
      "ingest.custom_event_json_values.insert",
    );
  });

  it("distinguishes an absent parent from an existing duplicate", () => {
    const writer = new LegacyEventWriter();
    expect(
      writer.classifyZeroChanges({ parentExists: false, eventExists: false }),
    ).toBe("waiting_for_visit");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: true }),
    ).toBe("duplicate");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: false }),
    ).toBe("unexpected");
  });
});

import type { DatabaseStatement } from "@/lib/db";
import {
  expandCustomEventDataJson,
  type ExpandedCustomEventData,
} from "@/lib/edge/ingest/custom-event-json";
import { prepareCustomEventStatements } from "@/lib/edge/ingest/legacy-event-statement-builder";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";

export interface EventWriterContext {
  sitePk: number;
  expanded: ExpandedCustomEventData;
  eventNameId: number;
  keyIds: Map<string, number>;
  pathIds: Map<string, number>;
}

export interface EventWriter {
  readonly name: string;
  readonly version: number;
  readonly requiresParentVisit: boolean;
  estimate(record: LegacyEventRecord): number;
  plan(
    record: LegacyEventRecord,
    context: EventWriterContext,
  ): readonly DatabaseStatement[];
  classifyZeroChanges(input: {
    parentExists: boolean;
    eventExists: boolean;
  }): "waiting_for_visit" | "duplicate" | "unexpected";
}

/** Keeps the existing structured custom event tables and statement builder. */
export class LegacyEventWriter implements EventWriter {
  readonly name = "legacy";
  readonly version = 1;
  readonly requiresParentVisit = true;

  estimate(record: LegacyEventRecord): number {
    const expanded = expandCustomEventDataJson(record.eventDataJson);
    if (!expanded.ok) throw new Error(expanded.error);
    // Event + nodes + values. Dictionary resolution has a separate budget.
    return 1 + expanded.data.nodes.length + expanded.data.values.length;
  }

  plan(
    record: LegacyEventRecord,
    context: EventWriterContext,
  ): readonly DatabaseStatement[] {
    return prepareCustomEventStatements(
      {
        ...record,
        createdAt: Math.floor(record.receivedAt / 1000),
      },
      context.expanded,
      {
        eventNameId: context.eventNameId,
        keyIds: context.keyIds,
        pathIds: context.pathIds,
      },
      context.sitePk,
    );
  }

  classifyZeroChanges(input: {
    parentExists: boolean;
    eventExists: boolean;
  }): "waiting_for_visit" | "duplicate" | "unexpected" {
    if (input.eventExists) return "duplicate";
    if (!input.parentExists) return "waiting_for_visit";
    return "unexpected";
  }
}

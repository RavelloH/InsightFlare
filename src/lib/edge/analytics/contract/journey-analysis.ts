import type {
  SessionPathOptions,
  SessionPathSelection,
} from "@/lib/session-paths/report";

import type { CalendarGranularity } from "./types";

/**
 * Optional analysis context used by journey list queries. API v1 and MCP offer
 * it as named parameters such as sessionPath, not as part of a filter.
 */
export type JourneyAnalysisContext =
  | {
      readonly type: "goal";
      readonly goalId: string;
    }
  | {
      readonly type: "funnel";
      readonly funnelId: string;
      readonly stepId: string;
      readonly expectedSemanticFingerprint?: string;
      readonly outcome?: "converted" | "dropoff";
    }
  | {
      /** Only lists of sessions have it. */
      readonly type: "path";
      readonly options: SessionPathOptions;
      /** Null for all sessions with a path. */
      readonly selection: SessionPathSelection | null;
    }
  | {
      /** Visitors behind one cell of the retention matrix; visitor lists only. */
      readonly type: "retention";
      readonly granularity: CalendarGranularity;
      /** Start of the cohort's bucket. */
      readonly cohort: number;
      readonly period: number;
      readonly outcome: "returned" | "notReturned";
      /** A return in the period or any later one. */
      readonly onOrAfter?: boolean;
      /** The report counted user IDs; this lists their visitors. */
      readonly countBy?: "user";
      readonly startEvent?: string;
      readonly returnEvent?: string;
    };

import type {
  SessionPathOptions,
  SessionPathSelection,
} from "@/lib/session-paths/report";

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
    };

import type {
  SessionPathOptions,
  SessionPathSelection,
} from "@/lib/session-paths/report";

/**
 * Optional analysis context used by journey list queries.  This is an
 * internal dashboard capability; it is intentionally not part of the public
 * API v1 filter contract.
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

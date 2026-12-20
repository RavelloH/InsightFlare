/**
 * These report identities share the generic event-detail endpoint, but the
 * supplemental aggregate is provided only to the authenticated dashboard.
 * Keep this in sync with the registered IDs and their standard migration.
 */
export const SUPPLEMENTAL_EVENT_REPORTS = {
  anchorNavigation: { name: "#anchor_navigation", id: -128 },
  uiInteraction: { name: "#ui_interaction", id: -129 },
  engagement: { name: "#engagement", id: -130 },
} as const;
export type SupplementalReportKind = keyof typeof SUPPLEMENTAL_EVENT_REPORTS;

export function supplementalReportKind(
  eventKey: string,
): SupplementalReportKind | undefined {
  return (
    Object.keys(SUPPLEMENTAL_EVENT_REPORTS) as SupplementalReportKind[]
  ).find(
    (kind) => eventKey === "system:" + SUPPLEMENTAL_EVENT_REPORTS[kind].name,
  );
}

export interface SupplementalRank {
  readonly value: string;
  readonly events: number;
}

export type SupplementalEventReport =
  | {
      readonly kind: "engagement";
      readonly segments: number;
      readonly validSegments: number;
      readonly activeMs: number | null;
      readonly visibleMs: number | null;
      readonly activeRatio: number | null;
      readonly endReasons: readonly SupplementalRank[];
    }
  | {
      readonly kind: "anchorNavigation";
      readonly navigations: number;
      readonly anchors: readonly SupplementalRank[];
      readonly methods: readonly SupplementalRank[];
      readonly actions: readonly SupplementalRank[];
    }
  | {
      readonly kind: "uiInteraction";
      readonly changes: number;
      readonly components: readonly SupplementalRank[];
      readonly types: readonly SupplementalRank[];
      readonly actions: readonly SupplementalRank[];
      readonly options: readonly SupplementalRank[];
    };

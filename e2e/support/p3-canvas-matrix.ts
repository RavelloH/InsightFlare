import type { CardSize } from "../../src/lib/custom-dashboards/contract/sizes";
import {
  type CanvasPreset,
  P3_PRESETS,
  type PresetCategory,
  type PresetId,
} from "../../src/lib/custom-dashboards/contract/visualization-v2";

export const P3_EVIDENCE_PROFILES = ["2", "4", "6", "focus"] as const;
export type P3EvidenceProfile = (typeof P3_EVIDENCE_PROFILES)[number];
export type P3EvidenceMode = "demo-worker" | "authenticated";
export type P3CaseStatus =
  "not-run" | "failed" | "rendered-without-oracle" | "passed";

export type P3Value =
  | { kind: "value"; value: string | number | boolean }
  | { kind: "missing" }
  | { kind: "null" };

export interface P3DataExpectation {
  /** Dataset and field IDs come from the saved config, not presentation labels. */
  readonly datasetId: string;
  readonly fieldId: string;
  /** With a key check a specific typed row; without a key use the independent total. */
  readonly key?: readonly P3Value[];
  readonly expected: P3Value;
}

export interface P3Fixture {
  readonly dashboardId: string;
  readonly cardId: string;
  readonly minimumRows?: number;
  readonly oracle?: readonly P3DataExpectation[];
  readonly expectedText?: string;
}

export interface P3Manifest {
  readonly mode: P3EvidenceMode;
  readonly expectedCandidateSha?: string;
  readonly requireClean?: boolean;
  readonly storageState?: string;
  readonly deniedStorageState?: string;
  readonly locale?: "en" | "zh" | "zh-tw" | "ja";
  readonly fixtures?: Readonly<Record<string, P3Fixture>>;
  readonly screenshots?: boolean;
  readonly presets?: readonly PresetId[];
}

export interface P3SemanticEvidence {
  readonly source: P3EvidenceMode | "content";
  readonly acceptedQueries: number;
  readonly rejectedQueries: number;
  readonly datasets: number;
  readonly rows: number;
  readonly materializedValues: number;
  readonly completeness: "complete" | "partial" | "unknown" | "not-applicable";
  readonly precision: "exact" | "approximate" | "unknown" | "not-applicable";
  readonly oracle: "passed" | "not-run";
  readonly assertions: number;
}

export interface P3VisualEvidence {
  readonly observedPreset: string;
  readonly profile: P3EvidenceProfile;
  readonly width: number;
  readonly height: number;
  readonly visibleDataMarks: number;
  readonly visibleTableRows: number;
  readonly readableDataValues: number;
  readonly accessibleDataTable: "passed" | "not-applicable";
  readonly keyboardFocus: "passed" | "not-applicable";
  readonly browserOverflow: number;
  readonly invalidGeometry: number;
  readonly screenshot?: string;
}

export interface P3EvidenceCase {
  readonly id: string;
  readonly preset: PresetId;
  readonly category: PresetCategory;
  readonly family: CanvasPreset["family"];
  readonly size: CardSize;
  readonly profile: P3EvidenceProfile;
  readonly defaultSize: boolean;
  status: P3CaseStatus;
  reason?: string;
  semantic?: P3SemanticEvidence;
  visual?: P3VisualEvidence;
}

export interface P3EvidenceResult {
  readonly schemaVersion: 1;
  readonly candidate: {
    readonly sha: string | null;
    readonly clean: boolean | null;
  };
  readonly mode: P3EvidenceMode | null;
  readonly generatedAt: string;
  readonly cases: P3EvidenceCase[];
}

export const p3FixtureKey = (preset: PresetId, size: CardSize) =>
  preset + "/" + size;
const qaDashboards: Readonly<Record<PresetCategory, string>> = {
  metric: "00000000-0000-4000-8000-00000000c101",
  trend: "00000000-0000-4000-8000-00000000c102",
  comparison: "00000000-0000-4000-8000-00000000c103",
  composition: "00000000-0000-4000-8000-00000000c104",
  distribution: "00000000-0000-4000-8000-00000000c105",
  multivariate: "00000000-0000-4000-8000-00000000c106",
  business: "00000000-0000-4000-8000-00000000c107",
  content: "00000000-0000-4000-8000-00000000c108",
};

export function resolveP3Fixture(
  run: P3Manifest,
  row: Pick<P3EvidenceCase, "preset" | "size" | "category">,
): P3Fixture | undefined {
  const explicit = run.fixtures?.[p3FixtureKey(row.preset, row.size)];
  if (explicit) return explicit;
  if (run.mode !== "demo-worker") return undefined;
  return {
    dashboardId: qaDashboards[row.category],
    cardId: row.preset + "--" + row.size,
  };
}

export function createP3Matrix(
  candidate: P3EvidenceResult["candidate"],
  mode: P3EvidenceMode | null,
): P3EvidenceResult {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    candidate,
    mode,
    cases: P3_PRESETS.flatMap((preset) =>
      (preset.allowedSizes as readonly CardSize[]).flatMap((size) =>
        P3_EVIDENCE_PROFILES.map((profile) => ({
          id: [preset.id, size, profile].join("/"),
          preset: preset.id,
          category: preset.category,
          family: preset.family,
          size,
          profile,
          defaultSize: size === preset.defaultSize,
          status: "not-run" as const,
          reason: "No browser result recorded",
        })),
      ),
    ),
  };
}

export function summarizeP3Matrix(matrix: P3EvidenceResult) {
  const counts: Record<P3CaseStatus, number> = {
    "not-run": 0,
    failed: 0,
    "rendered-without-oracle": 0,
    passed: 0,
  };
  for (const row of matrix.cases) counts[row.status]++;
  return {
    presets: new Set(matrix.cases.map((row) => row.preset)).size,
    scheduledCases: matrix.cases.length,
    renderedCases: counts.passed + counts["rendered-without-oracle"],
    counts,
    allPassed: counts.passed === matrix.cases.length,
    authenticatedProof: matrix.mode === "authenticated",
  };
}

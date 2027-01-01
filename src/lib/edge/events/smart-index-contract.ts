// Imported by the browser demo worker: keep this module free of imports.

export const OBSERVATION_LIMITS = {
  maxShapesPerQuery: 16,
  maxNamesPerQuery: 8,
  maxWritesPerObservation: 8,
  maxShapesPerInvocation: 32,
  maxCandidatesPerSite: 64,
  maxCandidatesPerDatabase: 512,
  observationWindowMs: 10 * 60 * 1000,
  bucketDays: 14,
  maxTrackedShapes: 512,
  listLimit: 200,
} as const;

export const SMART_INDEX_LIMITS = {
  candidatesPerDatabase: OBSERVATION_LIMITS.maxCandidatesPerDatabase,
  candidatesPerSite: OBSERVATION_LIMITS.maxCandidatesPerSite,
  observationsPerInvocation: OBSERVATION_LIMITS.maxWritesPerObservation,
  observationDays: OBSERVATION_LIMITS.bucketDays,
  maxSampleRows: 64,
  maxSamplePayloadBytes: 4096,
  expireCandidatesAfterDays: 30,
} as const;

export const PAYLOAD_INDEX_POLICIES = ["auto", "pinned", "disabled"] as const;
export type PayloadIndexPolicy = (typeof PAYLOAD_INDEX_POLICIES)[number];

export const SMART_INDEX_STATUSES = [
  "candidate",
  "evaluating",
  "effective",
  "deprecated",
] as const;
export type SmartIndexStatus = (typeof SMART_INDEX_STATUSES)[number];

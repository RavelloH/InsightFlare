import { getDemoSites, getDemoTeams } from "@/lib/demo/admin/users";
import {
  PAYLOAD_INDEX_POLICIES,
  type PayloadIndexPolicy,
  SMART_INDEX_LIMITS,
} from "@/lib/edge/events/smart-index-contract";
import type {
  SmartIndexDiagnostics,
  SmartIndexSample,
} from "@/lib/edge/events/smart-index-diagnostics";

type Candidate = SmartIndexDiagnostics["candidates"][number];

const DAY_MS = 86_400_000;

/** eventName, path, status, recommendation, requests, saved rows, build writes */
const SEEDS = [
  ["purchase", "/plan", "effective", "measure", 412, 3_998_500, 86_240],
  ["signup", "/source/channel", "effective", "measure", 268, 1_204_300, 41_870],
  ["search", "/query_type", "evaluating", "measure", 133, 0, 18_420],
  ["video_play", "/video_id", "candidate", "lowDemand", 6, 0, 0],
  ["checkout", "/coupon", "candidate", "buildScanBudget", 57, 0, 0],
  ["page_error", "/status_code", "deprecated", "lowCost", 21, 0, 0],
] as const;

// Changes are kept until the page reloads.
let enabled = true;
let candidates: Candidate[] | undefined;

function seed(): Candidate[] {
  const sites = getDemoTeams().flatMap((team) => getDemoSites(team.id));
  const now = Date.now();
  return SEEDS.map(
    ([eventName, path, status, recommendation, requests, saved, writes], i) => {
      const site = sites[i % sites.length]!;
      const built = writes > 0;
      return {
        id: i + 1,
        siteId: site.id,
        siteName: site.name,
        siteAutomatic: true,
        eventName,
        systemEvent: false,
        path,
        valueType: 1,
        status,
        policy: i === 1 ? "pinned" : "auto",
        physicalStatus: built ? "ready" : "absent",
        firstObservedAt: now - (20 - i) * DAY_MS,
        lastObservedAt: now - i * 3_600_000,
        lastEvaluatedAt:
          status === "candidate" ? null : now - (i + 1) * 5_400_000,
        indexCreatedAt: built ? now - (12 - i) * DAY_MS : null,
        indexDroppedAt: status === "deprecated" ? now - 3 * DAY_MS : null,
        cooldownUntil: status === "deprecated" ? now + DAY_MS / 2 : null,
        daily: Array.from({ length: 14 }, (_, day) => {
          const count = Math.round(
            (requests / 14) * (0.5 + ((day * 5 + i * 3) % 11) / 10),
          );
          return {
            day: (Math.floor(now / DAY_MS) - 13 + day) * DAY_MS,
            statements: count * 2,
            rewritten: status === "effective" && day > 2 ? count * 2 : 0,
          };
        }),
        revision: 1,
        recent: {
          requests,
          statements: requests * 2,
          rowsRead: requests * 9_600,
          costedStatements: requests * 2,
          managedRequests: requests,
          rewrittenStatements: status === "effective" ? requests : 0,
          activeDays: 7,
          managedDays: 7,
        },
        recommendation,
        lastErrorCode: null,
        verifiedPlanUses: status === "effective" ? requests : 0,
        estimatedNetSavedRows: saved,
        measuredBuildWrites: writes,
      };
    },
  );
}

const list = () => (candidates ??= seed());

export function generateDemoSmartIndex(
  status?: unknown,
): SmartIndexDiagnostics {
  const rows = list().map((row) =>
    row.policy === "disabled"
      ? { ...row, recommendation: "disabled" as const }
      : row,
  );
  const activity = rows[0]!.daily.map(({ day }, index) => ({
    day,
    statements: rows.reduce((a, row) => a + row.daily[index]!.statements, 0),
    rewritten: rows.reduce((a, row) => a + row.daily[index]!.rewritten, 0),
  }));
  const built = rows.filter((row) => row.physicalStatus === "ready");
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  return {
    enabled,
    summary: {
      candidates: rows.length,
      effective: built.filter((row) => row.status === "effective").length,
      evaluating: rows.filter((row) => row.status === "evaluating").length,
      built: built.length,
      saved: sum(rows.map((row) => row.estimatedNetSavedRows)),
      writes: sum(built.map((row) => row.measuredBuildWrites)),
    },
    limits: SMART_INDEX_LIMITS,
    activity,
    candidates: status ? rows.filter((row) => row.status === status) : rows,
    nextCursor: null,
  };
}

export function updateDemoSmartIndex(body: Record<string, unknown>) {
  if (typeof body.enabled === "boolean") enabled = body.enabled;
  if (typeof body.automatic === "boolean") {
    const siteAutomatic = body.automatic;
    candidates = list().map((row) =>
      row.siteId === body.siteId ? { ...row, siteAutomatic } : row,
    );
  }
  const policy = body.policy as PayloadIndexPolicy;
  if (PAYLOAD_INDEX_POLICIES.includes(policy)) {
    candidates = list().map((row) =>
      row.id === body.id ? { ...row, policy, revision: row.revision + 1 } : row,
    );
  }
}

export function sampleDemoSmartIndex(): SmartIndexSample {
  return {
    sampledAt: Date.now(),
    sampledEvents: 64,
    sampledTypedValues: 61,
    distinctValues: 9,
    largestValueGroup: 23,
    rowsRead: 64,
  };
}

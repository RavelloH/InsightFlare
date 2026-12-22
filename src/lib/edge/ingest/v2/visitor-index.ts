import { MAX_CLIENT_EVENT_LAG_MS } from "@/lib/edge/ingest/normalize";

/** Keep enough history for a pageview arriving at the allowed lateness limit. */
export const VISITOR_CANDIDATE_RETENTION_MS =
  1440 * 60_000 + MAX_CLIENT_EVENT_LAG_MS;

export interface VisitorCandidate {
  siteId: string;
  visitorId: string;
  visitId: string;
  sessionId: string;
  status: string;
  lastActivityAt: number;
  startedAt: number;
  hostname: string;
  pathname: string;
  queryString: string;
  hashFragment: string;
  country?: string;
  source: "local" | "persisted";
}

export interface VisitorQuery {
  siteId: string;
  visitorId: string;
  visitId: string;
  startedAt: number;
  sessionWindowMs: number;
  routePreviousHostname?: string;
  /** Set by the authorized /submit path only; an empty ID cannot match. */
  routePreviousVisitId?: string;
  routePreviousPathname?: string;
  routePreviousQueryString?: string;
  routePreviousHashFragment?: string;
}

export interface VisitorMatch {
  candidate: VisitorCandidate;
  routeMatch: 0 | 1 | 2;
}

export function routeMatch(
  candidate: VisitorCandidate,
  query: VisitorQuery,
): 0 | 1 | 2 {
  if (
    !query.routePreviousHostname ||
    !query.routePreviousPathname ||
    (candidate.status !== "open" && candidate.status !== "hidden_pending") ||
    candidate.hostname !== query.routePreviousHostname
  ) {
    return 0;
  }
  if (query.routePreviousVisitId !== undefined) {
    // The collector enabled aliasing. A pathname can no longer uniquely
    // identify an open tab, or match after a rule change. Only an explicitly
    // linked, earlier Visit may take the route-closing effect.
    return query.routePreviousVisitId === candidate.visitId &&
      candidate.startedAt <= query.startedAt &&
      candidate.lastActivityAt <= query.startedAt
      ? 2
      : 0;
  }
  if (candidate.pathname !== query.routePreviousPathname) return 0;
  const previousQuery = query.routePreviousQueryString || "";
  const previousHash = query.routePreviousHashFragment || "";
  if (
    candidate.queryString === previousQuery &&
    candidate.hashFragment === previousHash
  ) {
    return 2;
  }
  if (
    (candidate.queryString === previousQuery ||
      candidate.queryString === "" ||
      previousQuery === "") &&
    (candidate.hashFragment === previousHash ||
      candidate.hashFragment === "" ||
      previousHash === "")
  ) {
    return 1;
  }
  return 0;
}

function compareMatches(left: VisitorMatch, right: VisitorMatch): number {
  const active = (status: string) =>
    status === "open" || status === "hidden_pending" ? 1 : 0;
  return (
    right.routeMatch - left.routeMatch ||
    active(right.candidate.status) - active(left.candidate.status) ||
    right.candidate.lastActivityAt - left.candidate.lastActivityAt ||
    right.candidate.startedAt - left.candidate.startedAt
  );
}

/** V1 searches the DO buffer first, then D1 only on a local miss. */
export function findVisitorCandidate(
  candidates: Iterable<VisitorCandidate>,
  query: VisitorQuery,
): VisitorMatch | null {
  let local: VisitorMatch | null = null;
  let persisted: VisitorMatch | null = null;
  const cutoff = query.startedAt - query.sessionWindowMs;
  for (const candidate of candidates) {
    if (
      candidate.siteId !== query.siteId ||
      candidate.visitorId !== query.visitorId ||
      candidate.visitId === query.visitId ||
      candidate.sessionId === "" ||
      !(candidate.lastActivityAt >= cutoff) ||
      (query.routePreviousVisitId !== undefined &&
        candidate.startedAt > query.startedAt)
    )
      continue;
    const match = { candidate, routeMatch: routeMatch(candidate, query) };
    // Strict comparison preserves the previous stable-sort tie order.
    if (candidate.source === "local") {
      if (!local || compareMatches(match, local) < 0) local = match;
    } else if (
      candidate.source === "persisted" &&
      (!persisted || compareMatches(match, persisted) < 0)
    )
      persisted = match;
  }
  return local ?? persisted;
}

export function pruneVisitorCandidates(
  candidates: VisitorCandidate[],
  now: number,
  sessionWindowMs: number,
): VisitorCandidate[] {
  const cutoff = now - Math.max(sessionWindowMs, 30 * 60_000);
  return candidates.filter((candidate) => candidate.lastActivityAt >= cutoff);
}

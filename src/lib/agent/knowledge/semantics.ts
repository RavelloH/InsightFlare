// What numbers mean, in the same words for every interface. No tool, endpoint
// or parameter names belong here.

export const METRIC_SEMANTICS = {
  additivity:
    "Views count page views. Distinct visitors and sessions must not be added across time buckets or dimension cells.",
  teamTotals:
    "Team totals sum site-level counts; do not claim cross-site deduplication. Report units, filters, precision and actual range.",
  ratios:
    "Ratios use combined numerators and denominators, not unweighted averages. A zero denominator is undefined.",
  coverage:
    "Rollup and raw results may have different coverage; never infer data quality from one discrepancy without checking range and scope.",
} as const;

export const COMPLETENESS_SEMANTICS =
  "Report truncation or partial traversal; a page is not necessarily the complete population.";

export const SCOPE_SEMANTICS =
  "Event, session and visitor scopes change the observations included; do not silently change them.";

export const ANALYSIS_PRINCIPLES = {
  baseline:
    "Resolve the site, the range and the range to compare with before reading anything; compare periods of the same length and kind.",
  totalsFirst:
    "Read totals and the course over time first, then the few contributors that could explain the change.",
  recheck:
    "Check a candidate explanation once from another side, with the same filters, range and metric definition.",
  uncertainty:
    "Report what the data shows, sample sizes, incomplete or estimated values, and call an unshown cause a guess.",
  stop: "Stop when the question is answered, or when more reads cannot remove the uncertainty.",
} as const;

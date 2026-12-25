import type { DashboardQueryInput } from "@/lib/custom-dashboards/server/card-data";

type QueryName = { type: string; view?: string };
const names: Record<
  Exclude<DashboardQueryInput["type"], "performance">,
  QueryName
> = {
  overview: { type: "traffic", view: "summary" },
  timeseries: { type: "traffic", view: "timeseries" },
  breakdown: { type: "traffic", view: "breakdown" },
  team_sites: { type: "traffic", view: "sites" },
  events: { type: "events", view: "summary" },
  event_trend: { type: "events", view: "timeseries" },
  event_types: { type: "events", view: "types" },
  goal_summary: { type: "goal", view: "summary" },
  goal_timeseries: { type: "goal", view: "timeseries" },
  funnel: { type: "funnel" },
  realtime: { type: "realtime" },
  retention: { type: "retention" },
};

/** What a dashboard card reads, as a query of the query tool. */
export function dashboardQuery({
  type,
  params,
  ...input
}: DashboardQueryInput) {
  if (type !== "performance")
    return { ...input, ...names[type], ...(params ? { params } : {}) };
  const { mode: view = "summary", ...rest } = params ?? {};
  return { ...input, type, view, params: rest };
}

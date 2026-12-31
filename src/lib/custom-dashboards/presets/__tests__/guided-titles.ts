import type { GuidedTitles } from "@/lib/custom-dashboards/presets/guided";

/** Titles that show which template made them. */
export const guidedTitles: GuidedTitles = {
  activity: "Activity",
  trend: "Trend",
  page: "By page",
  total: (name: string) => `${name} total`,
  dailyTotal: (name: string) => `${name} daily`,
  statistics: (name: string) => `${name} statistics`,
  distribution: (name: string) => `${name} distribution`,
  successRate: (name: string, values: string) => `${name} = ${values}`,
  share: (name: string) => `${name} share`,
  shareOf: "share",
  matched: (values: string) => `is ${values}`,
  base: (name: string) => `has ${name}`,
  shareBy: (title: string, group: string) => `${title} by ${group}`,
  overTime: (name: string) => `${name} over time`,
  byValue: (name: string) => `By ${name}`,
  distinct: (name: string) => `${name} distinct`,
  averageBy: (name: string, group: string) => `${name} by ${group}`,
  totalBy: (name: string, group: string) => `${name} total by ${group}`,
  dailyAverage: (name: string) => `${name} daily average`,
  rawValue: (title: string) => `${title} (raw)`,
  scoped: (title: string, values: string) => `${title} [${values}]`,
};

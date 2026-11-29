import type { ComponentType } from "react";
import {
  RiBarChartBoxLine,
  RiBarChartHorizontalLine,
  RiDonutChartLine,
  RiFilter3Line,
  RiFireLine,
  RiGlobalLine,
  RiHashtag,
  RiLineChartLine,
  RiListOrdered2,
  RiListUnordered,
  RiPieChart2Line,
  RiRadarLine,
  RiRepeatLine,
  RiTable2,
  RiText,
} from "@remixicon/react";

import type { VisualizationType } from "@/lib/custom-dashboards/contract/config";

type IconComponent = ComponentType<{ className?: string }>;

/** One icon per visualization family, shared by card headers and pickers. */
export const VISUALIZATION_ICONS: Readonly<
  Record<VisualizationType, IconComponent>
> = {
  metric: RiHashtag,
  "metric-list": RiListUnordered,
  "time-series": RiLineChartLine,
  "category-bar": RiBarChartBoxLine,
  ranking: RiListOrdered2,
  donut: RiDonutChartLine,
  "ratio-bar": RiBarChartHorizontalLine,
  table: RiTable2,
  funnel: RiFilter3Line,
  "geo-map": RiGlobalLine,
  heatmap: RiFireLine,
  retention: RiRepeatLine,
  radar: RiRadarLine,
  text: RiText,
};

/** Metric tiles read as KPI blocks like the overview page: no header icon. */
export function headerIcon(type: VisualizationType): IconComponent | null {
  if (type === "metric" || type === "metric-list" || type === "text")
    return null;
  return VISUALIZATION_ICONS[type] ?? RiPieChart2Line;
}

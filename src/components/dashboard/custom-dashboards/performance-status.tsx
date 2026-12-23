import {
  METRIC_THRESHOLDS,
  metricStatus,
  type PerformanceStatus,
  STATUS_STYLE,
  statusColor,
  statusLabel,
} from "@/components/dashboard/site-pages/performance/model";
import type { PerformanceMetricKey } from "@/lib/dashboard-api/client/edge";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { HoverHint } from "./hover-hint";

/** The Web Vitals metric behind a dashboard definition, if any. */
export function performanceMetricOf(
  definitionId: string,
): PerformanceMetricKey | null {
  const key = definitionId.startsWith("performance.")
    ? definitionId.slice("performance.".length)
    : "";
  return key in METRIC_THRESHOLDS ? (key as PerformanceMetricKey) : null;
}

/** Great / needs improvement / poor, as on the performance page. */
export function performanceStatusOf(
  definitionId: string,
  value: number | null | undefined,
): Exclude<PerformanceStatus, "none"> | null {
  const metric = performanceMetricOf(definitionId);
  if (!metric) return null;
  const status = metricStatus(metric, value);
  return status === "none" ? null : status;
}

export { statusColor as performanceStatusColor };

/** Threshold bands, bottom to top, for charts of a Web Vitals metric. */
export function performanceBands(definitionId: string): Array<{
  status: Exclude<PerformanceStatus, "none">;
  from: number;
  to: number | null;
}> {
  const metric = performanceMetricOf(definitionId);
  if (!metric) return [];
  const { good, poor } = METRIC_THRESHOLDS[metric];
  return [
    { status: "great", from: 0, to: good },
    { status: "needs-improvement", from: good, to: poor },
    { status: "poor", from: poor, to: null },
  ];
}

/** The performance page's status icon, coloured by rating. */
export function PerformanceStatusIcon({
  status,
  messages,
  className,
}: {
  readonly status: Exclude<PerformanceStatus, "none">;
  readonly messages: AppMessages;
  readonly className?: string;
}) {
  const style = STATUS_STYLE[status];
  const Icon = style.icon;
  const label = statusLabel(messages, status);
  return (
    <HoverHint content={label}>
      <span
        role="img"
        aria-label={label}
        className={cn("inline-flex shrink-0", style.labelClassName, className)}
      >
        <Icon className="size-4" aria-hidden />
      </span>
    </HoverHint>
  );
}

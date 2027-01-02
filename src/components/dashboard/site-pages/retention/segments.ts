import { resolveDeviceTypeMeta } from "@/components/dashboard/journeys/journey-display";
import { hasDailyVisitorIds } from "@/components/dashboard/site-pages/retention/identity";
import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import type { RetentionBreakdown } from "@/lib/edge/analytics/contract/types";
import { resolveCountryLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

export function retentionSegmentLabel(
  breakdown: RetentionBreakdown,
  segment: NonNullable<RetentionData["segments"]>[number],
  locale: Locale,
  messages: AppMessages,
  identity?: RetentionData["visitorIdentity"],
): string {
  const labels = messages.retention;
  if (segment.other) return labels.segmentOther;
  const { value } = segment;
  if (breakdown === "referrer") return value || labels.segmentDirect;
  if (!value) return labels.segmentUnknown;
  if (breakdown === "country") {
    const { label } = resolveCountryLabel(value, locale, value);
    return hasDailyVisitorIds(identity, value)
      ? `${label} ${labels.dailyIdMark}`
      : label;
  }
  return resolveDeviceTypeMeta(
    value,
    messages.common.deviceLabels,
    labels.segmentUnknown,
  ).label;
}

export function retentionDimensionLabel(
  breakdown: RetentionBreakdown,
  labels: AppMessages["retention"],
): string {
  if (breakdown === "referrer") return labels.dimensionReferrer;
  return breakdown === "country"
    ? labels.dimensionCountry
    : labels.dimensionDevice;
}

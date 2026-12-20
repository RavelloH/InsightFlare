import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
export const MEDIA_REPORT_KEYS = {
  start: eventKey("#media_start", true),
  pause: eventKey("#media_pause", true),
  progress: eventKey("#media_progress", true),
  end: eventKey("#media_end", true),
  error: eventKey("#media_error", true),
} as const;
export const isMediaReportKey = (identity: string) =>
  Object.values(MEDIA_REPORT_KEYS).includes(identity);

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { NotificationFilters } from "@/lib/notifications/filters";

/** What a list says of a channel that does not take everything. */
export function filterSummary(
  copy: AppMessages["notificationChannels"],
  { types, severities }: Partial<NotificationFilters>,
): string {
  return [
    types ? formatI18nTemplate(copy.typeCount, { count: types.length }) : "",
    severities
      ? formatI18nTemplate(copy.severityCount, { count: severities.length })
      : "",
  ]
    .map((part) => (part ? ` · ${part}` : ""))
    .join("");
}

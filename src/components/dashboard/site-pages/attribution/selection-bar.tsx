import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { RiCloseLine, RiCursorLine } from "@remixicon/react";

import { CategoryLabel } from "@/components/dashboard/custom-dashboards/category-labels";
import {
  type AttributionMatch,
  formatAttributionMatch,
} from "@/lib/attribution/report";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { dimensionTabs, useValuePresentation } from "./attribution-values";

const VALUE = "\u0000";

/** The value whose credits the tables below show, or how to select one. */
export function SelectionBar({
  locale,
  messages,
  match,
  onClear,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly match: AttributionMatch | null;
  readonly onClear: () => void;
}) {
  const labels = messages.attribution;
  const present = useValuePresentation(
    match?.dimension ?? "channel",
    locale,
    messages,
  );
  // The place of the value depends on the language.
  const [before, after] = formatI18nTemplate(labels.selectionTitle, {
    dimension: match ? dimensionTabs([match.dimension], messages)[0].label : "",
    value: VALUE,
  }).split(VALUE);
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={match ? formatAttributionMatch(match) : "none"}
        role="status"
      >
        {match ? (
          <div className="flex items-center gap-3 border px-3 py-2 text-xs">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
              <span className="flex min-w-0 items-center gap-2">
                {before ? <span className="shrink-0">{before}</span> : null}
                <CategoryLabel presentation={present(match.value)} />
                {after ? <span className="shrink-0">{after}</span> : null}
              </span>
              <span className="text-muted-foreground">
                {labels.selectionNote}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={labels.clearSelection}
              title={labels.clearSelection}
              onClick={onClear}
            >
              <RiCloseLine />
            </Button>
          </div>
        ) : (
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <RiCursorLine className="mt-0.5 size-3.5 shrink-0" />
            <span>{labels.selectionHint}</span>
          </p>
        )}
      </AutoTransition>
    </AutoResizer>
  );
}

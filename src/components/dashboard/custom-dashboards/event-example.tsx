/** What a record of the event looks like, so that its reader knows which one
 * they chose and what its fields are about. */
import { useMemo, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Disclosure } from "@insightflare/ui/disclosure";
import { JsonTreePanel } from "@insightflare/ui/json-tree";

import { exampleStructure } from "@/lib/custom-dashboards/presets/examples";
import type { GuidedFields } from "@/lib/custom-dashboards/presets/guided";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

export function EventExample({
  read,
  window,
  locale,
  messages,
}: {
  readonly read: GuidedFields;
  /** What the records were read for. */
  readonly window: TimeWindow;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric.example;
  const { events } = messages;
  const [at, setAt] = useState(0);
  const { examples = [], fields } = read;
  const built = useMemo(() => exampleStructure(fields, copy), [fields, copy]);
  // A record that is read anew may be one of fewer.
  const index = Math.min(at, Math.max(0, examples.length - 1));
  const shown = examples[index] ?? built;
  const notes = [
    examples.length
      ? formatI18nTemplate(copy.real, {
          range: new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeZone: window.timeZone,
          }).formatRange(window.from, window.to - 1),
        })
      : copy.built,
    ...(examples.length && shown.masked ? [copy.masked] : []),
    ...(shown.cut ? [copy.cut] : []),
  ];
  return (
    <Disclosure
      title={copy.title}
      defaultOpen
      border={false}
      className="border px-3"
    >
      <p className="wrap-break-word">{notes.join(" ")}</p>
      {examples.length > 1 && (
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={copy.title}
        >
          {examples.map((_, entry) => (
            <Button
              key={entry}
              type="button"
              size="sm"
              variant={entry === index ? "secondary" : "ghost"}
              aria-pressed={entry === index}
              onClick={() => setAt(entry)}
            >
              {formatI18nTemplate(copy.record, { index: entry + 1 })}
            </Button>
          ))}
        </div>
      )}
      <div className="max-h-80 overflow-y-auto">
        <JsonTreePanel
          key={index}
          value={shown.value}
          labels={{
            expandField: events.expandField,
            collapseField: events.collapseField,
            copyJson: events.copyJson,
            copiedJson: events.copiedJson,
            copyJsonFailed: events.copyJsonFailed,
            copyValue: events.copyValue,
            copiedValue: events.copiedValue,
            copyValueFailed: events.copyValueFailed,
          }}
        />
      </div>
    </Disclosure>
  );
}

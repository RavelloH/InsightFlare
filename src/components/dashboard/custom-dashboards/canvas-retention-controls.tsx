import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";

import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy } from "./canvas-editor-copy";

export interface RetentionEventParams {
  readonly startEvent?: string;
  readonly returnEvent?: string;
}

/**
 * "signup" means the custom event, "system:purchase" a system event and an
 * empty box any event. Saved params always hold full event keys.
 */
export function retentionEventKey(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (parseEventKey(value)) return value;
  return `custom:${value}`;
}

/** Shows a saved key the way people type it: custom names bare. */
export function retentionEventInput(key: string | undefined): string {
  const parsed = key ? parseEventKey(key) : null;
  if (!parsed) return "";
  return parsed.system ? key! : parsed.name;
}

function EventBox({
  label,
  value,
  onCommit,
}: {
  readonly label: string;
  readonly value: string | undefined;
  readonly onCommit: (key: string | undefined) => void;
}) {
  const text = retentionEventInput(value);
  return (
    <Label className="grid content-start gap-1.5">
      <span>{label}</span>
      <Input
        key={text}
        defaultValue={text}
        placeholder="signup"
        onBlur={(event) => onCommit(retentionEventKey(event.target.value))}
      />
    </Label>
  );
}

/**
 * Cohort-matrix cards: which event puts a visitor in a cohort and which
 * event counts as coming back. Both empty keeps visit-based retention.
 */
export function CanvasRetentionEventControls({
  locale,
  value,
  onChange,
}: {
  readonly locale: Locale;
  readonly value: RetentionEventParams;
  readonly onChange: (next: RetentionEventParams) => void;
}) {
  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <EventBox
          label={canvasCopy(locale, "retentionStartEvent")}
          value={value.startEvent}
          onCommit={(startEvent) => onChange({ ...value, startEvent })}
        />
        <EventBox
          label={canvasCopy(locale, "retentionReturnEvent")}
          value={value.returnEvent}
          onCommit={(returnEvent) => onChange({ ...value, returnEvent })}
        />
      </div>
      <p className="text-muted-foreground text-xs">
        {canvasCopy(locale, "retentionEventHint")}
      </p>
    </div>
  );
}

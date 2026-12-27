import { useId } from "react";
import { Checkbox } from "@insightflare/ui/checkbox";

import type { AppMessages } from "@/lib/i18n/messages";

import { useAiAvailable } from "./use-ai-available";

/** Offered while AI can be used, and shown to turn it off again otherwise. */
export function ReportSummaryField({
  teamId,
  copy,
  checked,
  onChange,
}: {
  readonly teamId: string;
  readonly copy: AppMessages["aiReports"];
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const hintId = useId();
  const { reportSummaries } = useAiAvailable(teamId);
  if (!reportSummaries && !checked) return null;
  return (
    <div className="space-y-1">
      <label className="flex w-fit items-center gap-2 text-sm">
        <Checkbox
          checked={checked}
          aria-describedby={hintId}
          onCheckedChange={(next) => onChange(next === true)}
        />
        <span>{copy.label}</span>
      </label>
      <p id={hintId} className="text-xs leading-5 text-muted-foreground">
        {reportSummaries === false ? copy.unavailable : copy.hint}
      </p>
    </div>
  );
}

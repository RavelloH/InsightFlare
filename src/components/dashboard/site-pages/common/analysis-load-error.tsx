import { Button } from "@insightflare/ui/button";
import { RiRestartLine } from "@remixicon/react";

/** Analyses are not repeated by themselves, so a failed card offers it. */
export function AnalysisLoadError({
  message,
  retryLabel,
  onRetry,
}: {
  readonly message: string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-sm text-muted-foreground">{message}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={(event) => {
          // The card around it opens the details.
          event.stopPropagation();
          onRetry();
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <RiRestartLine data-icon="inline-start" aria-hidden="true" />
        {retryLabel}
      </Button>
    </div>
  );
}

import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import { RiSave3Line } from "@remixicon/react";

export function SaveButtonLabel({
  saving,
  save,
  savingLabel,
}: {
  saving: boolean;
  save: string;
  savingLabel: string;
}) {
  return (
    <AutoTransition
      initial={false}
      transitionKey={saving ? "saving" : "save"}
      className="inline-flex items-center gap-[var(--button-content-gap)]"
    >
      {saving ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <RiSave3Line data-icon="inline-start" />
      )}
      {saving ? savingLabel : save}
    </AutoTransition>
  );
}

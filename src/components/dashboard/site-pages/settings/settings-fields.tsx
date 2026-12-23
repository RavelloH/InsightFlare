import type { ReactNode } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";

import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { AnimatedMessage } from "./animated-message";
import { SaveButtonLabel } from "./save-button-label";

export function SettingsSection({
  id,
  title,
  description,
  children,
  danger = false,
}: {
  id: string;
  title: string;
  description: string;
  children: ReactNode;
  danger?: boolean;
}) {
  return (
    <section aria-labelledby={id} className="space-y-4">
      <div className="space-y-1 border-b pb-3">
        <h2
          id={id}
          className={cn(
            "text-base font-semibold",
            danger && "text-destructive",
          )}
        >
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">{children}</div>
    </section>
  );
}

/** An on/off setting: what it does on the left, the switch on the right. */
export function SettingsSwitch({
  id,
  label,
  description,
  error,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  label: string;
  description?: string;
  error?: string | false;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <Label htmlFor={id}>{label}</Label>
          {description && (
            <p id={id + "-help"} className="text-xs text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        <Switch
          id={id}
          aria-describedby={description ? id + "-help" : undefined}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      </div>
      <AnimatedMessage error>{error}</AnimatedMessage>
    </div>
  );
}

/** Holds a section back until the saved settings are known. */
export function SettingsReady({
  status,
  loadingLabel,
  errorLabel,
  children,
}: {
  status: "loading" | "error" | "ready";
  loadingLabel: string;
  errorLabel: string;
  children: ReactNode;
}) {
  return (
    <AutoTransition initial={false} duration={0.2} transitionKey={status}>
      {status === "ready" ? (
        children
      ) : (
        <div className="flex min-h-40 items-center justify-center text-sm text-muted-foreground">
          {status === "error" ? (
            errorLabel
          ) : (
            <Spinner className="size-5" aria-label={loadingLabel} />
          )}
        </div>
      )}
    </AutoTransition>
  );
}

/** One bar saves everything edited in the current section. */
export function SettingsSaveBar({
  dirty,
  valid = true,
  saving,
  disabled,
  copy,
  onDiscard,
  onSave,
}: {
  dirty: boolean;
  valid?: boolean;
  saving: boolean;
  disabled: boolean;
  copy: AppMessages["siteSettings"];
  onDiscard: () => void;
  /** Without it, the button submits the surrounding form. */
  onSave?: () => void;
}) {
  return (
    <div className="sticky bottom-0 z-10" data-settings-save-bar>
      <AutoResizer initial={false} duration={0.2}>
        <AutoTransition
          initial={false}
          transitionKey={dirty ? "dirty" : "clean"}
          duration={0.14}
        >
          {dirty && (
            <div className="flex flex-wrap items-center justify-between gap-3 border bg-background p-3">
              <p
                role="status"
                className={cn("text-sm", !valid && "text-destructive")}
              >
                {valid ? copy.unsaved.message : copy.unsaved.invalid}
              </p>
              <div className="ml-auto flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving || disabled}
                  onClick={onDiscard}
                >
                  {copy.unsaved.discard}
                </Button>
                <Button
                  type={onSave ? "button" : "submit"}
                  disabled={saving || disabled || !valid}
                  onClick={onSave}
                >
                  <SaveButtonLabel
                    saving={saving}
                    save={copy.save}
                    savingLabel={copy.saving}
                  />
                </Button>
              </div>
            </div>
          )}
        </AutoTransition>
      </AutoResizer>
    </div>
  );
}

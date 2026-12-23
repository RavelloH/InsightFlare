import type { ReactNode } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

import { PageFooter } from "@/components/page-footer";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import { AnimatedMessage } from "./animated-message";
import { SaveButtonLabel } from "./save-button-label";

export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-6">
      <PageHeading title={title} subtitle={description} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">{children}</div>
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

/** One bar at the bottom of the screen saves the current section. */
export function SettingsSaveBar({
  dirty,
  valid = true,
  saving,
  disabled,
  copy,
  onDiscard,
  form,
  onSave,
}: {
  dirty: boolean;
  valid?: boolean;
  saving: boolean;
  disabled: boolean;
  copy: AppMessages["siteSettings"];
  onDiscard: () => void;
  /** Submits this form instead of calling onSave. */
  form?: string;
  onSave?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <>
      {/* Lets the end of the page scroll clear of the bar. */}
      <div aria-hidden className={dirty ? "h-14" : undefined} />
      <PageFooter>
        <AnimatePresence initial={false}>
          {dirty && (
            <motion.div
              data-settings-save-bar
              className="bg-linear-to-t from-background/95 from-50% to-transparent pt-8"
              initial={{ opacity: 0, y: 24 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 24 }}
              transition={{
                duration: reducedMotion ? 0 : 0.2,
                ease: "easeInOut",
              }}
            >
              <div className="pointer-events-auto mx-auto flex w-full max-w-[1400px] flex-wrap items-center justify-between gap-3 px-4 pb-4 md:px-6">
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
                    type={form ? "submit" : "button"}
                    form={form}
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
            </motion.div>
          )}
        </AnimatePresence>
      </PageFooter>
    </>
  );
}

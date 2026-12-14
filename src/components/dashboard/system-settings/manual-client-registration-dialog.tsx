import { useEffect, useId, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import { RiAddLine } from "@remixicon/react";

import { type Locale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { optionalScopes, scope, supported } from "@/lib/oauth/scopes";

export type ManualOAuthClient = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  scope: string;
};

function generateClientId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return (
    "manual:" +
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

export function ManualClientRegistrationDialog({
  open,
  messages,
  locale,
  busy,
  onClose,
  onRegister,
}: {
  open: boolean;
  messages: AppMessages;
  locale: Locale;
  busy: boolean;
  onClose: () => void;
  onRegister: (client: ManualOAuthClient) => Promise<boolean>;
}) {
  const t = messages.integrations;
  const formId = useId();
  const [clientId, setClientId] = useState("");
  const [selected, setSelected] = useState<string[]>([scope]);
  useEffect(() => {
    if (open) {
      setClientId(generateClientId());
      setSelected([scope]);
    }
  }, [open]);
  const localeIndex = SUPPORTED_LOCALES.indexOf(locale);

  function toggle(permission: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) {
        next.add(permission);
        if (permission === "journey:read") next.add("analytics_detail:read");
        if (permission === "analysis:write" || permission === "analysis:delete")
          next.add("analysis:read");
      } else {
        next.delete(permission);
        if (permission === "analytics_detail:read") next.delete("journey:read");
        if (permission === "analysis:read") {
          next.delete("analysis:write");
          next.delete("analysis:delete");
        }
      }
      return supported.filter((item) => next.has(item));
    });
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <ResponsiveDialogContent desktopClassName="max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiAddLine}>
            {t.manualRegister}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {t.manualRegisterHint}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              const values = new FormData(event.currentTarget);
              if (
                await onRegister({
                  client_id: String(values.get("id")),
                  client_name: String(values.get("name")).trim(),
                  redirect_uris: [String(values.get("redirect"))],
                  scope: selected.join(" "),
                })
              )
                onClose();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="instance-client-name">{t.clientName}</Label>
              <Input
                id="instance-client-name"
                name="name"
                required
                maxLength={96}
                disabled={busy}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="instance-client-redirect">{t.redirect}</Label>
              <Input
                id="instance-client-redirect"
                name="redirect"
                type="url"
                required
                maxLength={2048}
                disabled={busy}
                placeholder="https://app.example.com/callback"
              />
              <p className="text-xs text-muted-foreground">
                {t.manualRedirectHint}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="instance-client-id">Client ID</Label>
              <Input
                id="instance-client-id"
                name="id"
                required
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
                pattern="manual:[a-z0-9_\-]{1,64}"
                maxLength={71}
                disabled={busy}
                className="font-mono"
              />
              <p className="text-xs text-muted-foreground">
                {t.manualClientIdHint}
              </p>
            </div>
            <fieldset className="space-y-3" disabled={busy}>
              <legend className="text-xs font-medium">{t.permissions}</legend>
              <p className="text-xs text-muted-foreground">
                {t.manualScopeHint}
              </p>
              {supported.map((permission) => {
                const label =
                  permission === scope
                    ? t.summary
                    : optionalScopes[permission as keyof typeof optionalScopes][
                        localeIndex
                      ];
                const id = formId + "-" + permission;
                return (
                  <div key={permission} className="flex items-start gap-2">
                    <Checkbox
                      id={id}
                      className="mt-0.5 shrink-0"
                      checked={selected.includes(permission)}
                      disabled={busy || permission === scope}
                      onCheckedChange={(checked) =>
                        toggle(permission, checked === true)
                      }
                    />
                    <Label
                      htmlFor={id}
                      className="min-w-0 flex-1 leading-relaxed"
                    >
                      {label}
                    </Label>
                  </div>
                );
              })}
            </fieldset>
          </form>
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {messages.systemSettings.cancel}
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Spinner /> : <RiAddLine />}
            {t.register}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

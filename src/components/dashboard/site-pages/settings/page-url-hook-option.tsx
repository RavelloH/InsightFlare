import { Label } from "@insightflare/ui/label";
import { Switch } from "@insightflare/ui/switch";

import { parseBlockingRules } from "@/lib/blocking";
import type { AppMessages } from "@/lib/i18n/messages";
import { allowsPathless404 } from "@/lib/tracker-settings";

export function readPageUrlHookSettings(raw: unknown) {
  return {
    pageUrlHookEnabled:
      (raw as { pageUrlHookEnabled?: unknown } | null)?.pageUrlHookEnabled ===
      true,
    pageUrlHookAllowed: allowsPathless404(parseBlockingRules(raw)),
  };
}

export function pageUrlHookPatch(
  checked: boolean,
  persisted: ReturnType<typeof readPageUrlHookSettings>,
): { pageUrlHookEnabled?: boolean } {
  return checked !== persisted.pageUrlHookEnabled &&
    (!checked || persisted.pageUrlHookAllowed)
    ? { pageUrlHookEnabled: checked }
    : {};
}

export function PageUrlHookOption({
  checked,
  allowed,
  locked,
  onCheckedChange,
  copy,
}: {
  checked: boolean;
  allowed: boolean;
  locked: boolean;
  onCheckedChange: (checked: boolean) => void;
  copy: AppMessages["siteSettings"];
}) {
  const id = "site-settings-page-url-hook";
  return (
    <div className="flex items-start justify-between gap-4 border-t pt-3">
      <div className="space-y-1">
        <Label htmlFor={id}>{copy.pageUrlHookLabel}</Label>
        <p id={id + "-help"} className="text-sm text-muted-foreground">
          {copy.pageUrlHookDescription}
        </p>
        <p id={id + "-policy"} className="text-xs text-muted-foreground">
          {allowed ? copy.pageUrlHookPolicy : copy.pageUrlHookBlocked}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={id + "-help " + id + "-policy"}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={locked || (!allowed && !checked)}
      />
    </div>
  );
}

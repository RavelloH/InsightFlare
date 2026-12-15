import { useId } from "react";
import { Checkbox } from "@insightflare/ui/checkbox";

import { resolveLocale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import {
  permissionDescription,
  permissionGroups,
  permissionLabels,
  scope,
  scopeDependencies,
  updateScope,
} from "@/lib/oauth/scopes";

/** Protocol scopes stay internal; show the same localized names in every OAuth entry point. */
export function PermissionSelector({
  value,
  onChange,
  locale,
  allowedScopes,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  locale: string;
  allowedScopes: readonly string[];
  disabled?: boolean;
}) {
  const id = useId();
  const index = SUPPORTED_LOCALES.indexOf(resolveLocale(locale));
  const selected = new Set(value.split(" "));
  return (
    <div className="grid gap-3">
      {permissionGroups.map((group) => {
        const visible = group.scopes.filter(
          (key) =>
            key === scope || allowedScopes.includes(key) || selected.has(key),
        );
        if (!visible.length) return null;
        return (
          <div
            key={group.scopes[0]}
            role="group"
            aria-label={group.label[index]}
          >
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              {group.label[index]}
            </div>
            <div className="grid gap-1 pl-5">
              {visible.map((key) => {
                const fieldId = id + "-" + key;
                const descriptionId = fieldId + "-description";
                const labelId = fieldId + "-label";
                const locked =
                  disabled ||
                  key === scope ||
                  (!selected.has(key) &&
                    (!allowedScopes.includes(key) ||
                      (!!scopeDependencies[key] &&
                        !allowedScopes.includes(scopeDependencies[key]))));
                return (
                  <label
                    key={key}
                    htmlFor={fieldId}
                    className="flex cursor-pointer items-start gap-2 py-0.5"
                  >
                    <Checkbox
                      id={fieldId}
                      className="mt-0.5 shrink-0"
                      checked={selected.has(key)}
                      disabled={locked}
                      aria-labelledby={labelId}
                      aria-describedby={descriptionId}
                      onCheckedChange={(checked) =>
                        onChange(
                          updateScope(
                            value,
                            key,
                            checked === true,
                            allowedScopes,
                          ),
                        )
                      }
                    />
                    <div className="grid min-w-0 gap-0">
                      <span id={labelId} className="text-xs">
                        {permissionLabels[key][index]}
                      </span>
                      <span
                        id={descriptionId}
                        className="text-[11px] text-muted-foreground"
                      >
                        {permissionDescription(key, index)}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

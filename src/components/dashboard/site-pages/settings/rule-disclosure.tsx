import type { ReactNode } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Disclosure } from "@insightflare/ui/disclosure";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

/** Tucks an optional rule editor away, while its state stays visible. */
export function RuleDisclosure({
  icon,
  title,
  description,
  copy,
  count,
  valid,
  changed,
  children,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
  copy: AppMessages["siteSettings"]["advanced"];
  count: number;
  valid: boolean;
  changed: boolean;
  children: ReactNode;
}) {
  const status = !valid
    ? "invalid"
    : changed
      ? "modified"
      : count
        ? "saved"
        : "none";
  return (
    <Disclosure
      triggerClassName="px-4"
      contentClassName="space-y-4 px-4 text-foreground"
      title={
        <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <span className="min-w-0 space-y-1">
            <span className="flex items-center gap-2 text-sm">
              {icon}
              {title}
            </span>
            {description && (
              <span className="block font-normal text-muted-foreground">
                {description}
              </span>
            )}
          </span>
          <AutoTransition
            as="span"
            initial={false}
            transitionKey={status}
            duration={0.14}
          >
            {status === "none" ? (
              <span className="font-normal text-muted-foreground">
                {copy.unset}
              </span>
            ) : (
              <Badge
                data-rule-status={status}
                variant={status === "invalid" ? "destructive" : "outline"}
                className={
                  status === "modified"
                    ? "border-warning-border bg-warning-surface text-warning-text"
                    : undefined
                }
              >
                {status === "saved"
                  ? formatI18nTemplate(copy.ruleCount, { count })
                  : copy[status]}
              </Badge>
            )}
          </AutoTransition>
        </span>
      }
    >
      {children}
    </Disclosure>
  );
}

import { useId } from "react";
import { Badge } from "@insightflare/ui/badge";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";

import type { AppMessages } from "@/lib/i18n/messages";
import { isCreatableProjectType, PROJECT_TYPES } from "@/lib/project-type";
import { cn } from "@/lib/utils";

import { PROJECT_TYPE_ICONS, projectTypeCopy } from "./project-type-icons";

export const WEB_PROJECT_ANALYTICS = [
  "overview",
  "realtime",
  "pages",
  "referrers",
  "campaigns",
  "sessions",
  "visitors",
  "events",
  "funnels",
  "goals",
  "retention",
  "geo",
  "devices",
  "browsers",
  "performance",
] as const;

export function ProjectTypeSelector({ messages }: { messages: AppMessages }) {
  const id = useId();
  const copy = messages.projects;
  const commonTools = copy.capabilities.tools;
  const tools = [copy.advancedFilters, ...commonTools];
  const capabilities = {
    web: [
      [copy.dataCollection, copy.capabilities.webCollection],
      [
        copy.analytics,
        WEB_PROJECT_ANALYTICS.map((key) => messages.navigation[key]),
      ],
      [copy.tools, tools],
    ],
    app: [
      [copy.dataCollection, copy.capabilities.appCollection],
      [copy.analytics, copy.capabilities.appAnalytics],
      [copy.tools, tools],
    ],
    server: [
      [copy.dataCollection, copy.capabilities.serverCollection],
      [copy.analytics, copy.capabilities.serverAnalytics],
      [copy.tools, [copy.eventFilters, ...commonTools]],
    ],
  } as const;

  return (
    <div className="min-w-0 space-y-3">
      <div className="space-y-1">
        <p id={id + "-title"} className="text-sm font-medium">
          {copy.chooseType}
        </p>
        <FieldDescription id={id + "-description"}>
          {copy.chooseTypeDescription}
        </FieldDescription>
      </div>
      <RadioGroup
        value="web"
        aria-labelledby={id + "-title"}
        aria-describedby={id + "-description"}
        className="min-w-0 gap-3"
      >
        {PROJECT_TYPES.map((type) => {
          const disabled = !isCreatableProjectType(type);
          const Icon = PROJECT_TYPE_ICONS[type];
          const typeId = id + "-" + type;
          const profile = projectTypeCopy(messages, type);

          return (
            <Field
              key={type}
              className="min-w-0 gap-0 border border-border transition-colors hover:bg-muted/20 has-[[data-state=checked]]:border-foreground/30 has-[[data-state=checked]]:bg-muted/30 has-[[data-state=checked]]:hover:bg-muted/40"
            >
              <FieldLabel
                htmlFor={typeId}
                className={cn(
                  "grid min-w-0 gap-2 px-4 pt-4 pb-2 text-xs leading-normal font-normal has-[:disabled]:opacity-100",
                  !disabled && "cursor-pointer",
                )}
              >
                <span className="flex min-h-8 min-w-0 items-start justify-between gap-3">
                  <span className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
                    <span
                      id={typeId + "-label"}
                      className="text-sm font-medium"
                    >
                      {profile.name}
                    </span>
                    {disabled ? (
                      <Badge id={typeId + "-status"} variant="secondary">
                        {copy.unavailable}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-2.5">
                    <RadioGroupItem
                      id={typeId}
                      className="size-5 rounded-none [&_[data-slot=radio-group-indicator]>span]:size-2.5 [&_[data-slot=radio-group-indicator]>span]:rounded-none"
                      value={type}
                      disabled={disabled}
                      aria-labelledby={typeId + "-label"}
                      aria-describedby={
                        typeId +
                        "-description " +
                        typeId +
                        "-use-cases" +
                        (disabled ? " " + typeId + "-status" : "")
                      }
                    />
                    <Icon
                      className="size-8 text-muted-foreground"
                      aria-hidden
                    />
                  </span>
                </span>
                <span className="grid gap-1 text-muted-foreground">
                  <span id={typeId + "-description"}>
                    {profile.description}
                  </span>
                  <span id={typeId + "-use-cases"}>{profile.useCases}</span>
                </span>
              </FieldLabel>
              <Disclosure title={copy.features} className="mx-4 mb-1">
                {capabilities[type].map(([label, entries]) => (
                  <div key={label} className="space-y-1">
                    <FieldDescription>{label}</FieldDescription>
                    <ul className="flex flex-wrap gap-1">
                      {entries.map((entry) => (
                        <li key={entry} className="min-w-0 max-w-full">
                          <Badge
                            variant="outline"
                            className="h-auto max-w-full whitespace-normal wrap-anywhere"
                          >
                            {entry}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </Disclosure>
            </Field>
          );
        })}
      </RadioGroup>
    </div>
  );
}

import { useId } from "react";
import { Badge } from "@insightflare/ui/badge";
import { Label } from "@insightflare/ui/label";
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
        <p id={id + "-description"} className="text-sm text-muted-foreground">
          {copy.chooseTypeDescription}
        </p>
      </div>
      <RadioGroup
        value="web"
        aria-labelledby={id + "-title"}
        aria-describedby={id + "-description"}
        className="items-stretch md:grid-cols-3"
      >
        {PROJECT_TYPES.map((type) => {
          const disabled = !isCreatableProjectType(type);
          const Icon = PROJECT_TYPE_ICONS[type];
          const typeId = id + "-" + type;
          const profile = projectTypeCopy(messages, type);

          return (
            <div
              key={type}
              className={cn(
                "min-w-0 space-y-3 rounded-md border p-3",
                disabled ? "border-border" : "border-foreground/45 bg-muted/25",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <RadioGroupItem
                  id={typeId}
                  value={type}
                  disabled={disabled}
                  aria-describedby={
                    typeId +
                    "-description" +
                    (disabled ? " " + typeId + "-status" : "")
                  }
                />
                <Label
                  htmlFor={typeId}
                  className={cn("gap-1.5", !disabled && "cursor-pointer")}
                >
                  <Icon className="size-4 shrink-0" aria-hidden />
                  {profile.name}
                </Label>
                {disabled ? (
                  <Badge id={typeId + "-status"} variant="secondary">
                    {copy.unavailable}
                  </Badge>
                ) : null}
              </div>
              <div id={typeId + "-description"} className="space-y-1 text-sm">
                <p>{profile.description}</p>
                <p className="text-muted-foreground">{profile.useCases}</p>
              </div>
              <div className="space-y-2">
                <p className="text-xs font-medium">
                  {disabled ? copy.planned : copy.available}
                </p>
                {capabilities[type].map(([label, entries]) => (
                  <div key={label} className="space-y-1">
                    <p className="text-xs text-muted-foreground">{label}</p>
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
              </div>
            </div>
          );
        })}
      </RadioGroup>
    </div>
  );
}

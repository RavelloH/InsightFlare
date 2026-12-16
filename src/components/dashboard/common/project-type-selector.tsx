import { useId } from "react";
import { Badge } from "@insightflare/ui/badge";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
} from "@insightflare/ui/field";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import { RiArrowRightSLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { isCreatableProjectType, PROJECT_TYPES } from "@/lib/project-type";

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
        className="min-w-0 gap-2"
      >
        {PROJECT_TYPES.map((type) => {
          const disabled = !isCreatableProjectType(type);
          const Icon = PROJECT_TYPE_ICONS[type];
          const typeId = id + "-" + type;
          const profile = projectTypeCopy(messages, type);

          return (
            <Field
              key={type}
              orientation="horizontal"
              className="min-w-0 grid-cols-[auto_minmax(0,1fr)] has-[[data-state=checked]]:border-ring"
            >
              <RadioGroupItem
                id={typeId}
                className="mt-0.5 rounded-none [&_[data-slot=radio-group-indicator]>span]:rounded-none"
                value={type}
                disabled={disabled}
                aria-describedby={
                  typeId +
                  "-description" +
                  (disabled ? " " + typeId + "-status" : "")
                }
              />
              <FieldContent className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <FieldLabel
                    htmlFor={typeId}
                    className="inline-flex min-h-5 items-center gap-1.5"
                  >
                    <Icon className="size-4 shrink-0" aria-hidden />
                    {profile.name}
                  </FieldLabel>
                  {disabled ? (
                    <Badge id={typeId + "-status"} variant="secondary">
                      {copy.unavailable}
                    </Badge>
                  ) : null}
                </div>
                <FieldDescription id={typeId + "-description"}>
                  {profile.description}
                </FieldDescription>
                <details className="group/capabilities">
                  <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                    <RiArrowRightSLine
                      className="size-3.5 shrink-0 group-open/capabilities:rotate-90"
                      aria-hidden
                    />
                    {disabled ? copy.planned : copy.available}
                  </summary>
                  <div className="space-y-2 pt-2">
                    <FieldDescription>{profile.useCases}</FieldDescription>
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
                  </div>
                </details>
              </FieldContent>
            </Field>
          );
        })}
      </RadioGroup>
    </div>
  );
}

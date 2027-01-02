import { useState } from "react";
import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Clickable } from "@insightflare/ui/clickable";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import { RiArrowDownSLine, RiArrowUpSLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import {
  NOTIFICATION_FILTER_SEVERITIES,
  NOTIFICATION_FILTER_TYPES,
} from "@/lib/notifications/filters";

import type { FilterFormState } from "./model";

/** Everything, or only what is ticked. */
function Choices<T extends string>({
  allLabel,
  all,
  offered,
  labels,
  chosen,
  emptyHint,
  onChange,
}: {
  allLabel: string;
  all: boolean;
  offered: readonly T[];
  labels: Record<T, string>;
  chosen: string[];
  emptyHint: string;
  onChange: (all: boolean, chosen: string[]) => void;
}) {
  return (
    <div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={all}
          onCheckedChange={(checked) => onChange(!!checked, chosen)}
        />
        {allLabel}
      </label>
      <AutoResizer duration={0.2}>
        <AutoTransition
          transitionKey={all ? "all" : chosen.length ? "some" : "none"}
          duration={0.18}
          initial={false}
        >
          {all ? null : (
            <div className="space-y-2 py-1 pt-2">
              <div className="grid gap-2 pl-6 sm:grid-cols-2">
                {offered.map((item) => (
                  <label key={item} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={chosen.includes(item)}
                      onCheckedChange={(checked) =>
                        onChange(
                          false,
                          checked
                            ? [...chosen, item]
                            : chosen.filter((other) => other !== item),
                        )
                      }
                    />
                    {labels[item]}
                  </label>
                ))}
              </div>
              {chosen.length ? null : (
                <p className="text-xs text-warning-text">{emptyHint}</p>
              )}
            </div>
          )}
        </AutoTransition>
      </AutoResizer>
    </div>
  );
}

export interface ScopeValue extends FilterFormState {
  allTeams: boolean;
  teamIds: string[];
  siteIds: string[];
}

/** Which teams, sites and notifications a channel takes. */
export function ScopeFields({
  messages,
  teams,
  sites,
  sitesReady,
  value,
  onChange,
}: {
  messages: AppMessages;
  /** Left out for a team channel, which is of one team. */
  teams?: Array<{ id: string; name: string }>;
  sites: Array<{ id: string; name: string; domain: string; teamId?: string }>;
  /** Whether every site the person can read has been loaded. */
  sitesReady?: boolean;
  value: ScopeValue;
  onChange: (patch: Partial<ScopeValue>) => void;
}) {
  const copy = messages.notificationChannels;
  // Open where something is set, so that it is not kept out of sight.
  const [advanced, setAdvanced] = useState(!value.allSeverities);
  // Chosen sites stay listed, so that none is kept out of sight.
  const offeredSites =
    teams && !value.allTeams
      ? sites.filter(
          (site) =>
            value.teamIds.includes(site.teamId ?? "") ||
            value.siteIds.includes(site.id),
        )
      : sites;
  // Lost or deleted sites are shown too, so that they can be taken out.
  const unavailableSites = sitesReady
    ? value.siteIds
        .filter((id) => !sites.some((site) => site.id === id))
        .map((id) => ({
          id,
          name: `${copy.unavailableSite} (${id.slice(0, 8)})`,
        }))
    : [];

  return (
    <>
      {teams ? (
        <Field>
          <FieldLabel>{copy.teamsLabel}</FieldLabel>
          <FieldDescription>{copy.teamsDescription}</FieldDescription>
          <div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={value.allTeams}
                onCheckedChange={(checked) => onChange({ allTeams: !!checked })}
              />
              {copy.allTeams}
            </label>
            <AutoResizer duration={0.2}>
              <AutoTransition
                transitionKey={value.allTeams ? "all" : "some"}
                duration={0.18}
                initial={false}
              >
                {value.allTeams ? null : (
                  <div className="space-y-2 py-1 pt-2">
                    {teams.map((team) => (
                      <label
                        key={team.id}
                        className="flex items-center gap-2 pl-6 text-sm"
                      >
                        <Checkbox
                          checked={value.teamIds.includes(team.id)}
                          onCheckedChange={(checked) =>
                            onChange({
                              teamIds: checked
                                ? [...value.teamIds, team.id]
                                : value.teamIds.filter((id) => id !== team.id),
                            })
                          }
                        />
                        <span className="min-w-0 truncate">{team.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </AutoTransition>
            </AutoResizer>
          </div>
        </Field>
      ) : null}

      <Field>
        <FieldLabel>{copy.scopeLabel}</FieldLabel>
        <FieldDescription>{copy.scopeDescription}</FieldDescription>
        <SiteScopeSelector
          ariaLabel={copy.scopeLabel}
          allSitesLabel={copy.allSites}
          selectedSiteIds={value.siteIds}
          sites={[...offeredSites, ...unavailableSites]}
          onChange={(siteIds) => onChange({ siteIds })}
        />
      </Field>

      <Field>
        <FieldLabel>{copy.typesLabel}</FieldLabel>
        <FieldDescription>{copy.typesDescription}</FieldDescription>
        <Choices
          allLabel={copy.allTypes}
          all={value.allTypes}
          offered={NOTIFICATION_FILTER_TYPES}
          labels={copy.types}
          chosen={value.types}
          emptyHint={copy.nothingChosen}
          onChange={(allTypes, types) => onChange({ allTypes, types })}
        />
      </Field>

      <div>
        <Clickable
          aria-expanded={advanced}
          className="flex items-center gap-1 text-sm text-muted-foreground"
          onClick={() => setAdvanced((open) => !open)}
        >
          {advanced ? (
            <RiArrowUpSLine className="size-4" />
          ) : (
            <RiArrowDownSLine className="size-4" />
          )}
          {copy.advanced}
        </Clickable>
        <AutoResizer duration={0.2}>
          <AutoTransition
            transitionKey={advanced ? "open" : "closed"}
            duration={0.18}
            initial={false}
          >
            {advanced ? (
              <Field className="pt-3">
                <FieldLabel>{copy.severitiesLabel}</FieldLabel>
                <FieldDescription>
                  {copy.severitiesDescription}
                </FieldDescription>
                <Choices
                  allLabel={copy.allSeverities}
                  all={value.allSeverities}
                  offered={NOTIFICATION_FILTER_SEVERITIES}
                  labels={copy.severities}
                  chosen={value.severities}
                  emptyHint={copy.nothingChosen}
                  onChange={(allSeverities, severities) =>
                    onChange({ allSeverities, severities })
                  }
                />
              </Field>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </div>
    </>
  );
}

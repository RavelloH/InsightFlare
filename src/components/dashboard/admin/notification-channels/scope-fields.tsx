import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";

import type { AppMessages } from "@/lib/i18n/messages";

export interface ScopeValue {
  allTeams: boolean;
  teamIds: string[];
  siteIds: string[];
}

/** Which teams and sites a channel takes. */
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
    </>
  );
}

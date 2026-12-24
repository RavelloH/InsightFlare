import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Label } from "@insightflare/ui/label";

import {
  DASHBOARD_LIMITS,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy } from "./canvas-editor-copy";
import { Choice } from "./canvas-form-parts";
import type { SourceCatalog } from "./source-catalog";

/** The sites of one team that are read together; two at the least. */
function SiteSet({
  sites,
  selected,
  label,
  onChange,
}: {
  readonly sites: SourceCatalog["sites"];
  readonly selected: readonly string[];
  readonly label: string;
  readonly onChange: (siteIds: readonly string[]) => void;
}) {
  return (
    <fieldset className="grid max-h-48 min-w-0 gap-2 overflow-auto">
      <legend className="mb-2 text-xs font-medium">{label}</legend>
      {sites.map((site) => {
        const checked = selected.includes(site.id);
        return (
          <Label key={site.id} className="flex min-w-0 items-center gap-2">
            <Checkbox
              checked={checked}
              disabled={
                checked
                  ? selected.length <= 2
                  : selected.length >= DASHBOARD_LIMITS.sitesPerSource
              }
              onCheckedChange={(next) =>
                onChange(
                  next === true
                    ? [...selected, site.id]
                    : selected.filter((id) => id !== site.id),
                )
              }
            />
            <span className="truncate">{site.name}</span>
          </Label>
        );
      })}
    </fieldset>
  );
}

const keyOf = (source: DataSource, setTeam: string | undefined) =>
  source.type === "sites"
    ? `sites:${setTeam ?? "current"}`
    : source.type === "site"
      ? `site:${source.siteId}`
      : `team:${source.teamId}`;

/**
 * Where data comes from: one site, chosen sites of a team, or a whole team.
 * The card editor, the preset gallery and new dashboards ask the same way.
 * Only kinds that `accepts` allows are offered; a stored source outside the
 * viewer's catalog stays selected under its own name.
 */
export function SourcePicker({
  label,
  placeholder,
  source,
  accepts,
  catalog,
  locale,
  onChange,
}: {
  readonly label: string;
  /** Shown while nothing is chosen. */
  readonly placeholder?: string;
  readonly source: DataSource | undefined;
  readonly accepts: (type: DataSource["type"]) => boolean;
  readonly catalog: SourceCatalog;
  readonly locale: Locale;
  readonly onChange: (source: DataSource) => void;
}) {
  const teamSites = (teamId: string) =>
    catalog.sites.filter((site) => site.teamId === teamId);
  const chosen = source?.type === "sites" ? source.siteIds : undefined;
  const setTeam = catalog.sites.find(({ id }) => chosen?.includes(id))?.teamId;
  // The list of sites opens by itself; one that was there already stands still.
  const [opensLater] = useState(!chosen);
  const options = [
    ...(accepts("site")
      ? catalog.sites.map((site) => ({
          id: `site:${site.id}`,
          label: site.name,
        }))
      : []),
    ...(accepts("sites")
      ? catalog.teams
          .filter(({ id }) => teamSites(id).length > 1)
          .map((team) => ({
            id: `sites:${team.id}`,
            label: `${team.name} · ${canvasCopy(locale, "chosenSites")}`,
          }))
      : []),
    ...(accepts("team")
      ? catalog.teams.map((team) => ({
          id: `team:${team.id}`,
          label: `${team.name} · ${canvasCopy(locale, "wholeTeam")}`,
        }))
      : []),
  ];
  const value = source ? keyOf(source, setTeam) : "";
  const known = !source || options.some(({ id }) => id === value);
  return (
    <>
      <Choice
        label={label}
        value={value}
        placeholder={placeholder}
        options={
          known
            ? options
            : [{ id: value, label: catalog.label(source) }, ...options]
        }
        onChange={(next) => {
          if (!options.some((item) => item.id === next)) return;
          const id = next.slice(next.indexOf(":") + 1);
          if (next.startsWith("team:")) onChange({ type: "team", teamId: id });
          else if (next.startsWith("site:"))
            onChange({ type: "site", siteId: id });
          else {
            const ids = teamSites(id).map((site) => site.id);
            // Start from the site already in use, then the team's next one.
            const used = source?.type === "site" ? source.siteId : "";
            const first = ids.includes(used) ? used : ids[0]!;
            onChange({
              type: "sites",
              siteIds: [first, ids.find((other) => other !== first)!],
            });
          }
        }}
      />
      {chosen && setTeam ? (
        <AutoResizer
          initial={opensLater}
          duration={0.2}
          className="min-w-0 sm:col-span-2"
        >
          <AutoTransition
            transitionKey={setTeam}
            initial={opensLater}
            duration={0.18}
          >
            <SiteSet
              sites={teamSites(setTeam)}
              selected={chosen}
              label={canvasCopy(locale, "chosenSites")}
              onChange={(siteIds) =>
                onChange({ type: "sites", siteIds: [...siteIds] })
              }
            />
          </AutoTransition>
        </AutoResizer>
      ) : null}
    </>
  );
}

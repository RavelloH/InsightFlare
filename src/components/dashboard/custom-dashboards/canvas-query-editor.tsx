import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RiDeleteBinLine } from "@remixicon/react";

import { FilterEditor } from "@/components/dashboard/filters/filter-editor";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import {
  DASHBOARD_LIMITS,
  DASHBOARD_RANGE_PRESETS,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  DATA_KINDS,
  DataControls,
  type DataKind,
  dataKind,
} from "./canvas-data-controls";
import { canvasCopy } from "./canvas-editor-copy";
import { makeCanvasQuery } from "./canvas-editor-model";
import { Reveal } from "./canvas-editor-motion";
import { Choice } from "./canvas-form-parts";
import type { SourceCatalog } from "./source-catalog";

const KIND_LABELS = {
  visit: "kindVisit",
  session: "kindSession",
  visitor: "kindVisitor",
  event: "kindEvent",
  fixed: "kindFixed",
  realtime: "kindRealtime",
} as const satisfies Record<DataKind, Parameters<typeof canvasCopy>[1]>;

/** The sites of one team a query reads together; two at the least. */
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
    <fieldset className="grid max-h-48 min-w-0 gap-2 overflow-auto sm:col-span-2">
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

/**
 * One query of the card: where the data comes from, what it measures, and
 * (folded away) its own date range, comparison and filters.
 */
export function CanvasQueryEditor({
  query,
  index,
  catalog,
  messages,
  locale,
  removable,
  onChange,
  onRemove,
}: {
  readonly query: DashboardQueryV2;
  /** Position in the card, from 0; the form names queries by it. */
  readonly index: number;
  readonly catalog: SourceCatalog;
  readonly messages: AppMessages;
  readonly locale: Locale;
  readonly removable: boolean;
  readonly onChange: (query: DashboardQueryV2) => void;
  readonly onRemove: () => void;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [operandOpen, setOperandOpen] = useState(false);
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const siteId = query.source.type === "site" ? query.source.siteId : undefined;
  const kind = dataKind(query);
  const siteOptions = catalog.sites.map((site) => ({
    id: `site:${site.id}`,
    label: site.name,
  }));
  // Explore reads any scope; a fixed report only those its metric supports.
  const accepts = (type: DataSource["type"]) =>
    query.kind === "explore" ||
    (query.kind === "fixed" &&
      Boolean(DATA_DEFINITIONS[query.definitionId]?.sources.includes(type)));
  const teamSites = (teamId: string) =>
    catalog.sites.filter((site) => site.teamId === teamId);
  const setTeam =
    query.source.type === "sites"
      ? catalog.sites.find(
          ({ id }) =>
            query.source.type === "sites" && query.source.siteIds.includes(id),
        )?.teamId
      : undefined;
  const sourceOptions =
    query.kind === "realtime"
      ? siteOptions
      : [
          ...siteOptions,
          ...catalog.teams
            .filter(({ id }) => accepts("sites") && teamSites(id).length > 1)
            .map((team) => ({
              id: `sites:${team.id}`,
              label: `${team.name} · ${copy("chosenSites")}`,
            })),
          ...catalog.teams.map((team) => ({
            id: `team:${team.id}`,
            label: `${team.name} · ${copy("wholeTeam")}`,
          })),
        ];
  const sourceKey =
    query.source.type === "sites"
      ? `sites:${setTeam ?? "current"}`
      : query.source.type === "site"
        ? `site:${query.source.siteId}`
        : `team:${query.source.teamId}`;
  const shownSources = sourceOptions.some(({ id }) => id === sourceKey)
    ? sourceOptions
    : [{ id: sourceKey, label: catalog.label(query.source) }, ...sourceOptions];
  const fallbackSite = siteId ?? catalog.sites[0]?.id ?? "";
  const changeKind = (value: string) => {
    const next = DATA_KINDS.find((item) => item === value);
    if (!next || next === kind || !fallbackSite) return;
    const made =
      next === "fixed" || next === "realtime"
        ? makeCanvasQuery(fallbackSite, next, query.id)
        : makeCanvasQuery(fallbackSite, "explore", query.id, next);
    // Keep the chosen sites; realtime data is read from one site.
    const kept =
      next === "realtime"
        ? null
        : dashboardQueryV2Schema.safeParse({ ...made, source: query.source });
    onChange({
      ...(kept?.success ? kept.data : made),
      label: query.label,
      context: query.context,
    });
  };
  const context = query.context;
  const changeSource = (source: DataSource) => {
    const parsed = dashboardQueryV2Schema.safeParse({ ...query, source });
    if (parsed.success) onChange(parsed.data);
  };
  // Fixed team reports take no filter of their own; Explore applies it.
  const ignoresFilter =
    query.kind === "fixed" &&
    query.source.type === "team" &&
    Boolean(context.filterDsl || context.filterMode === "independent");
  return (
    <section
      aria-label={formatI18nTemplate(copy("queryLabel"), { index: index + 1 })}
      className="flex min-w-0 flex-col gap-4 border border-border p-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-sm font-medium">
          {formatI18nTemplate(copy("queryLabel"), { index: index + 1 })}
        </span>
        {removable ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${copy("remove")} · ${formatI18nTemplate(copy("queryLabel"), { index: index + 1 })}`}
            onClick={onRemove}
          >
            <RiDeleteBinLine />
          </Button>
        ) : null}
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Choice
          label={copy("scope")}
          value={sourceKey}
          options={shownSources}
          onChange={(value) => {
            if (!sourceOptions.some((item) => item.id === value)) return;
            const id = value.slice(value.indexOf(":") + 1);
            if (value.startsWith("sites:")) {
              const ids = teamSites(id).map((site) => site.id);
              // Start from the site already in use, then the team's next one.
              const first = ids.includes(siteId ?? "") ? siteId! : ids[0]!;
              changeSource({
                type: "sites",
                siteIds: [first, ids.find((other) => other !== first)!],
              });
            } else
              changeSource(
                value.startsWith("team:")
                  ? { type: "team", teamId: id }
                  : { type: "site", siteId: id },
              );
          }}
        />
        <Choice
          label={copy("queryKind")}
          value={kind}
          options={DATA_KINDS.map((id) => ({
            id,
            label: copy(KIND_LABELS[id]),
          }))}
          onChange={changeKind}
        />
        {query.source.type === "sites" && setTeam ? (
          <SiteSet
            sites={teamSites(setTeam)}
            selected={query.source.siteIds}
            label={copy("chosenSites")}
            onChange={(siteIds) =>
              changeSource({ type: "sites", siteIds: [...siteIds] })
            }
          />
        ) : null}
        <Label className="grid min-w-0 gap-1.5 sm:col-span-2">
          <span>{copy("seriesName")}</span>
          <Input
            value={query.label ?? ""}
            maxLength={80}
            placeholder={copy("seriesNamePlaceholder")}
            onChange={(event) => {
              const label = event.target.value;
              const { label: _old, ...rest } = query;
              onChange(label ? { ...query, label } : rest);
            }}
          />
        </Label>
      </div>
      <DataControls
        query={query}
        messages={messages}
        locale={locale}
        onChange={onChange}
      />
      <div className="grid min-w-0 gap-3 border-t pt-4">
        <h4 className="text-xs font-medium">{copy("rangeAndFilters")}</h4>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {query.kind !== "realtime" ? (
            <>
              <Choice
                label={copy("queryRange")}
                value={context.range?.preset ?? "inherit"}
                options={[
                  {
                    id: "inherit",
                    label: messages.customDashboards.editor.dateInherit,
                  },
                  ...(context.range?.preset === "custom"
                    ? [{ id: "custom", label: rangeLabel(messages, "custom") }]
                    : []),
                  ...DASHBOARD_RANGE_PRESETS.map((id) => ({
                    id,
                    label: rangeLabel(messages, id),
                  })),
                ]}
                onChange={(value) => {
                  const preset = DASHBOARD_RANGE_PRESETS.find(
                    (item) => item === value,
                  );
                  if (preset || value === "inherit")
                    onChange({
                      ...query,
                      context: {
                        ...context,
                        range: preset ? { preset } : undefined,
                      },
                    });
                }}
              />
              <Choice
                label={copy("comparison")}
                value={context.comparison ?? "inherit"}
                options={[
                  { id: "inherit", label: copy("comparisonInherit") },
                  { id: "off", label: copy("comparisonOff") },
                  { id: "never", label: copy("comparisonNever") },
                  {
                    id: "previous",
                    label: messages.dashboardHeader.previousPeriod,
                  },
                ]}
                onChange={(value) => {
                  if (
                    value === "inherit" ||
                    value === "off" ||
                    value === "never" ||
                    value === "previous"
                  )
                    onChange({
                      ...query,
                      context: { ...context, comparison: value },
                    });
                }}
              />
            </>
          ) : null}
          <Choice
            label={copy("filterDsl")}
            value={context.filterMode}
            options={[
              { id: "inherit", label: copy("inherit") },
              { id: "independent", label: copy("independent") },
            ]}
            onChange={(value) =>
              onChange({
                ...query,
                context: {
                  ...context,
                  filterMode:
                    value === "independent" ? "independent" : "inherit",
                },
              })
            }
          />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen(!filterOpen)}
            >
              {context.filterDsl ? copy("editFilter") : copy("addFilter")}
            </Button>
            {context.filterDsl ? (
              <>
                <code className="min-w-0 break-all text-xs text-muted-foreground">
                  {context.filterDsl}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    onChange({
                      ...query,
                      context: { ...context, filterDsl: "" },
                    })
                  }
                >
                  {copy("clearFilter")}
                </Button>
              </>
            ) : null}
          </div>
          <Reveal
            id={filterOpen ? "filter-open" : "filter-closed"}
            empty={!filterOpen}
            pull="-mt-2"
          >
            {filterOpen ? (
              <FilterEditor
                audience="private-dashboard"
                id={`canvas-filter-${query.id}`}
                initialFilterDsl={context.filterDsl}
                messages={messages}
                siteId={siteId}
                onApply={(filterDsl) => {
                  onChange({ ...query, context: { ...context, filterDsl } });
                  setFilterOpen(false);
                }}
                onCancel={() => setFilterOpen(false)}
                applyLabel={copy("apply")}
                cancelLabel={messages.customDashboards.actions.cancel}
              />
            ) : null}
          </Reveal>
          <Reveal
            id={ignoresFilter ? "team-filter" : "ok"}
            empty={!ignoresFilter}
            pull="-mt-2"
          >
            {ignoresFilter ? (
              <p className="text-xs text-destructive">
                {copy("teamFilterInline")}
              </p>
            ) : null}
          </Reveal>
          {/* A V1 calculation operand keeps its own condition on top of the
              query's filter; it stays editable and removable. */}
          {context.operandFilterDsl ? (
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-xs font-medium">
                  {copy("operandFilter")}
                </span>
                <code className="min-w-0 break-all text-xs text-muted-foreground">
                  {context.operandFilterDsl}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-expanded={operandOpen}
                  onClick={() => setOperandOpen(!operandOpen)}
                >
                  {copy("editFilter")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const { operandFilterDsl: _removed, ...rest } = context;
                    onChange({ ...query, context: rest });
                    setOperandOpen(false);
                  }}
                >
                  {copy("clearFilter")}
                </Button>
              </div>
              {operandOpen ? (
                <FilterEditor
                  audience="private-dashboard"
                  id={`canvas-operand-filter-${query.id}`}
                  initialFilterDsl={context.operandFilterDsl}
                  messages={messages}
                  siteId={siteId}
                  onApply={(operandFilterDsl) => {
                    const { operandFilterDsl: _old, ...rest } = context;
                    onChange({
                      ...query,
                      context: operandFilterDsl
                        ? { ...rest, operandFilterDsl }
                        : rest,
                    });
                    setOperandOpen(false);
                  }}
                  onCancel={() => setOperandOpen(false)}
                  applyLabel={copy("apply")}
                  cancelLabel={messages.customDashboards.actions.cancel}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

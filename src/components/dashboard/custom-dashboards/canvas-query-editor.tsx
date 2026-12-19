import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RiDeleteBinLine } from "@remixicon/react";

import { FilterEditor } from "@/components/dashboard/filters/filter-editor";
import { rangeLabel } from "@/components/dashboard/shell/dashboard-header-controls/range";
import { DASHBOARD_RANGE_PRESETS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { DATA_KINDS, DataControls, dataKind } from "./canvas-data-controls";
import { canvasCopy } from "./canvas-editor-copy";
import { makeCanvasQuery } from "./canvas-editor-model";
import { Reveal } from "./canvas-editor-motion";
import { Choice } from "./canvas-form-parts";
import type { SourceCatalog } from "./source-catalog";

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
  const sourceOptions =
    query.kind === "explore" || query.kind === "realtime"
      ? siteOptions
      : [
          ...siteOptions,
          ...catalog.teams.map((team) => ({
            id: `team:${team.id}`,
            label: `${team.name} · ${copy("wholeTeam")}`,
          })),
        ];
  const sourceKey =
    query.source.type === "sites"
      ? "sites:current"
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
    const made = makeCanvasQuery(
      fallbackSite,
      next === "visit" || next === "event" ? "explore" : next,
      query.id,
      next === "event" ? "event" : "visit",
    );
    onChange({ ...made, label: query.label, context: query.context });
  };
  const context = query.context;
  const rangeText =
    query.kind === "realtime"
      ? copy("realtimeRange")
      : context.range?.preset
        ? rangeLabel(messages, context.range.preset)
        : messages.customDashboards.editor.dateInherit;
  const scopeSummary = [
    rangeText,
    context.filterMode === "independent"
      ? copy("independent")
      : copy("inherit"),
    context.filterDsl ? copy("filtered") : "",
  ]
    .filter(Boolean)
    .join(" · ");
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
            const source = value.startsWith("team:")
              ? { type: "team", teamId: id }
              : { type: "site", siteId: id };
            const parsed = dashboardQueryV2Schema.safeParse({
              ...query,
              source,
            });
            if (parsed.success) onChange(parsed.data);
          }}
        />
        <Choice
          label={copy("queryKind")}
          value={kind}
          options={DATA_KINDS.map((id) => ({
            id,
            label: copy(
              id === "visit"
                ? "kindVisit"
                : id === "event"
                  ? "kindEvent"
                  : id === "fixed"
                    ? "kindFixed"
                    : "kindRealtime",
            ),
          }))}
          onChange={changeKind}
        />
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
      <Disclosure
        title={
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span>{copy("rangeAndFilters")}</span>
            <span className="font-normal text-muted-foreground">
              {scopeSummary}
            </span>
          </span>
        }
        contentClassName="grid gap-3 text-sm text-foreground"
      >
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
                  {
                    id: "previous",
                    label: messages.dashboardHeader.previousPeriod,
                  },
                ]}
                onChange={(value) => {
                  if (
                    value === "inherit" ||
                    value === "off" ||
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
            id={
              query.source.type === "team" &&
              (context.filterDsl || context.filterMode === "independent")
                ? "team-filter"
                : "ok"
            }
            empty={
              !(
                query.source.type === "team" &&
                (context.filterDsl || context.filterMode === "independent")
              )
            }
            pull="-mt-2"
          >
            {query.source.type === "team" &&
            (context.filterDsl || context.filterMode === "independent") ? (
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
      </Disclosure>
    </section>
  );
}

import { useState } from "react";
import { revenueCurrencies } from "@insightflare/sdk-core/currencies";
import { useQuery } from "@tanstack/react-query";

import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  ATTRIBUTION_MODELS,
} from "@/lib/attribution/report";
import {
  type CanvasDomainReport,
  canvasDomainReportSchema,
} from "@/lib/custom-dashboards/contract/domain-reports";
import type { Locale } from "@/lib/i18n/config";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { REVENUE_DIMENSIONS } from "@/lib/revenue/report";
import {
  SESSION_PATH_DIRECTIONS,
  SESSION_PATH_DIRECTORIES,
  SESSION_PATH_NODES,
  SESSION_PATH_STEPS,
} from "@/lib/session-paths/report";

import { canvasCopy, canvasValueLabel } from "./canvas-editor-copy";
import { AdvancedOptions, Choice, TextField } from "./canvas-form-parts";
import { siteGoalsQueryOptions } from "./card-data";

type DomainPatch = Record<string, unknown>;
const codes = revenueCurrencies().map((id) => ({ id, label: id }));
const plain = (values: readonly (number | string)[]) =>
  values.map((value) => ({ id: String(value), label: String(value) }));

/** Hold partially typed paths and expressions until the complete value can
 * become part of the executable query. */
function DomainText({
  label,
  value,
  placeholder,
  optional,
  commit,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder: string;
  readonly optional?: boolean;
  readonly commit: (text: string | undefined) => boolean;
}) {
  const [draft, setDraft] = useState(value);
  const [invalid, setInvalid] = useState(false);
  const [source, setSource] = useState(value);
  // Undo and other outside edits replace the value under the field.
  if (source !== value) {
    setSource(value);
    setDraft(value);
    setInvalid(false);
  }
  return (
    <TextField
      label={label}
      value={draft}
      placeholder={placeholder}
      invalid={invalid}
      onChange={(text) => {
        setDraft(text);
        setInvalid(false);
      }}
      onBlur={(text) =>
        setInvalid(
          text.trim() !== value &&
            !commit(optional && !text.trim() ? undefined : text.trim()),
        )
      }
    />
  );
}

function parseJson(text: string | undefined): unknown {
  if (!text) return [];
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function CanvasDomainControls({
  value,
  definitionId,
  shape,
  siteId,
  locale,
  onChange,
}: {
  readonly value: CanvasDomainReport;
  readonly definitionId: string;
  readonly shape: "scalar" | "time-series" | "category-series";
  readonly siteId: string;
  readonly locale: Locale;
  readonly onChange: (report: CanvasDomainReport) => void;
}) {
  const messages = getRuntimeMessages(locale);
  const { attribution, revenue, sessionPaths } = messages;
  const editor = messages.customDashboards.editor;
  const categorized = shape === "category-series";
  const goals = useQuery(
    siteGoalsQueryOptions(siteId, value.kind === "attribution"),
  );
  const apply = (patch: DomainPatch) => {
    const parsed = canvasDomainReportSchema.safeParse({ ...value, ...patch });
    if (!parsed.success) return false;
    onChange(parsed.data);
    return true;
  };
  const goalChoices =
    goals.data?.data.items.map(({ id, name }) => ({ id, label: name })) ?? [];
  const groupLabel = messages.customDashboards.presets.params.dimension;
  const limit = categorized ? (
    <DomainText
      label={canvasCopy(locale, "rowLimit")}
      value={String(value.limit)}
      placeholder="20"
      commit={(text) => apply({ limit: Number(text) })}
    />
  ) : null;
  const currency =
    value.kind !== "path" &&
    (value.kind === "revenue" || value.conversion.kind === "purchase") ? (
      <>
        <Choice
          label={revenue.currency}
          value={value.convertTo ? "convert" : "native"}
          options={[
            { id: "native", label: revenue.originalCurrencies },
            { id: "convert", label: revenue.convertTo },
          ]}
          onChange={(mode) => {
            const code = value.convertTo ?? value.currency ?? "USD";
            apply(
              mode === "convert"
                ? { currency: undefined, convertTo: code }
                : { currency: code, convertTo: undefined },
            );
          }}
        />
        <Choice
          label={value.convertTo ? revenue.convertTo : revenue.currency}
          value={value.convertTo ?? value.currency ?? "USD"}
          options={codes}
          onChange={(code) =>
            apply(value.convertTo ? { convertTo: code } : { currency: code })
          }
        />
      </>
    ) : null;

  if (value.kind === "revenue") {
    const dimensions: Readonly<Record<string, string>> = {
      campaign: revenue.campaign,
      kind: revenue.kind,
      device: revenue.device,
      country: revenue.country,
    };
    return (
      <>
        {currency}
        {categorized ? (
          <Choice
            label={groupLabel}
            value={value.dimension}
            options={REVENUE_DIMENSIONS.map((id) => ({
              id,
              label: dimensions[id] ?? canvasValueLabel(id, locale),
            }))}
            onChange={(dimension) => apply({ dimension })}
          />
        ) : null}
        {limit}
      </>
    );
  }

  if (value.kind === "attribution") {
    const { conversion } = value;
    const initialTargets = {
      purchase: { kind: "purchase" },
      goal: goalChoices[0] && { kind: "goal", goalId: goalChoices[0].id },
      event: { kind: "event", eventKey: "custom:signup" },
      page: { kind: "page", path: "/" },
      filter: { kind: "filter", expression: 'page.path eq "/"' },
    } as const;
    const dimensions: Readonly<Record<string, string>> = attribution.dimensions;
    return (
      <>
        {definitionId !== "attribution.revenue" ? (
          <Choice
            label={attribution.conversion}
            value={conversion.kind}
            options={[
              { id: "purchase", label: attribution.purchases },
              ...(goalChoices.length || conversion.kind === "goal"
                ? [{ id: "goal", label: attribution.goals }]
                : []),
              { id: "event", label: attribution.events },
              { id: "page", label: attribution.pages },
              { id: "filter", label: attribution.customCondition },
            ]}
            onChange={(kind) => {
              const target =
                initialTargets[kind as keyof typeof initialTargets];
              if (target)
                apply({
                  conversion: target,
                  currency: kind === "purchase" ? "USD" : undefined,
                  convertTo: undefined,
                });
            }}
          />
        ) : null}
        {conversion.kind === "goal" ? (
          <Choice
            label={editor.goal}
            value={conversion.goalId}
            options={
              goalChoices.some(({ id }) => id === conversion.goalId)
                ? goalChoices
                : [
                    { id: conversion.goalId, label: conversion.goalId },
                    ...goalChoices,
                  ]
            }
            onChange={(goalId) =>
              apply({ conversion: { ...conversion, goalId } })
            }
          />
        ) : null}
        {conversion.kind === "event" ? (
          <DomainText
            key="event"
            label={attribution.events}
            value={conversion.eventKey}
            placeholder="custom:signup"
            commit={(eventKey) =>
              apply({ conversion: { ...conversion, eventKey } })
            }
          />
        ) : null}
        {conversion.kind === "page" ? (
          <DomainText
            key="page"
            label={attribution.pages}
            value={conversion.path}
            placeholder="/pricing"
            commit={(path) => apply({ conversion: { ...conversion, path } })}
          />
        ) : null}
        {conversion.kind === "filter" ? (
          <DomainText
            key="filter"
            label={attribution.customCondition}
            value={conversion.expression}
            placeholder={'page.path eq "/pricing"'}
            commit={(expression) =>
              apply({ conversion: { ...conversion, expression } })
            }
          />
        ) : null}
        {conversion.kind === "purchase" ? (
          <Choice
            label={attribution.renewals}
            value={String(conversion.includeRenewals)}
            options={[
              { id: "false", label: attribution.withoutRenewals },
              { id: "true", label: attribution.withRenewals },
            ]}
            onChange={(renewals) =>
              apply({
                conversion: {
                  ...conversion,
                  includeRenewals: renewals === "true",
                },
              })
            }
          />
        ) : (
          <Choice
            label={attribution.counting}
            value={value.counting}
            options={ATTRIBUTION_COUNTINGS.map((id) => ({
              id,
              label: attribution.countings[id],
            }))}
            onChange={(counting) => apply({ counting })}
          />
        )}
        {currency}
        <Choice
          label={attribution.lookback}
          value={String(value.lookbackDays)}
          options={ATTRIBUTION_LOOKBACKS.map((days) => ({
            id: String(days),
            label: formatI18nTemplate(attribution.lookbackDays, { days }),
          }))}
          onChange={(days) => apply({ lookbackDays: Number(days) })}
        />
        {categorized || shape === "time-series" ? (
          <>
            <Choice
              label={attribution.model}
              value={value.model}
              options={ATTRIBUTION_MODELS.map((id) => ({
                id,
                label: attribution.models[id],
              }))}
              onChange={(model) => apply({ model })}
            />
            <Choice
              label={groupLabel}
              value={value.dimension}
              options={ATTRIBUTION_DIMENSIONS.map((id) => ({
                id,
                label: dimensions[id] ?? canvasValueLabel(id, locale),
              }))}
              onChange={(dimension) =>
                apply({ dimension, creditedValue: undefined })
              }
            />
          </>
        ) : null}
        {shape === "time-series" ? (
          <DomainText
            key={value.dimension}
            label={attribution.trendBy}
            value={value.creditedValue ?? ""}
            placeholder={canvasCopy(locale, "none")}
            optional
            commit={(creditedValue) => apply({ creditedValue })}
          />
        ) : null}
        {limit}
      </>
    );
  }

  return (
    <>
      <Choice
        label={sessionPaths.nodesLabel}
        value={value.nodes}
        options={SESSION_PATH_NODES.map((id) => ({
          id,
          label: sessionPaths.nodes[id],
        }))}
        onChange={(nodes) => apply({ nodes })}
      />
      <Choice
        label={sessionPaths.direction}
        value={value.direction}
        options={SESSION_PATH_DIRECTIONS.map((id) => ({
          id,
          label: sessionPaths[id].title,
        }))}
        onChange={(direction) => apply({ direction })}
      />
      <DomainText
        label={sessionPaths.start.anchor}
        value={value.start ?? ""}
        optional
        placeholder="page:/pricing"
        commit={(start) => apply({ start })}
      />
      <DomainText
        label={sessionPaths.end.anchor}
        value={value.end ?? ""}
        optional
        placeholder="event:custom:signup"
        commit={(end) => apply(end ? { end } : { end, missed: false })}
      />
      {value.end ? (
        <Choice
          label={sessionPaths.outcome}
          value={String(value.missed)}
          options={[
            { id: "false", label: sessionPaths.reached },
            { id: "true", label: sessionPaths.missedEnd },
          ]}
          onChange={(missed) => apply({ missed: missed === "true" })}
        />
      ) : null}
      <Choice
        label={sessionPaths.steps}
        value={String(value.steps)}
        options={plain(SESSION_PATH_STEPS)}
        onChange={(steps) => {
          const count = Number(steps);
          apply({
            steps: count,
            through: value.through.filter(({ step }) => step <= count),
          });
        }}
      />
      {definitionId !== "path.edges" ? limit : null}
      <div className="sm:col-span-2">
        <AdvancedOptions label={sessionPaths.onlyThrough}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Choice
              label={sessionPaths.ids}
              value={String(value.mergeIds)}
              options={[
                { id: "true", label: sessionPaths.mergeIds },
                { id: "false", label: sessionPaths.keepIds },
              ]}
              onChange={(mergeIds) => apply({ mergeIds: mergeIds === "true" })}
            />
            <Choice
              label={sessionPaths.directories}
              value={String(value.directories)}
              options={SESSION_PATH_DIRECTORIES.map((count) => ({
                id: String(count),
                label: count
                  ? formatI18nTemplate(sessionPaths.mergeDirectories, { count })
                  : sessionPaths.keepDirectories,
              }))}
              onChange={(directories) =>
                apply({ directories: Number(directories) })
              }
            />
            <DomainText
              label={sessionPaths.excluded}
              value={value.exclude.length ? JSON.stringify(value.exclude) : ""}
              placeholder={'["page:/login"]'}
              optional
              commit={(text) => apply({ exclude: parseJson(text) })}
            />
            <DomainText
              label={sessionPaths.onlyThrough}
              value={value.through.length ? JSON.stringify(value.through) : ""}
              placeholder={'[{"step":2,"node":"page:/pricing"}]'}
              optional
              commit={(text) => apply({ through: parseJson(text) })}
            />
          </div>
        </AdvancedOptions>
      </div>
    </>
  );
}

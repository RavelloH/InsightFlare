import { type ReactNode, useMemo } from "react";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Field, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiDeleteBinLine, RiFilter2Line } from "@remixicon/react";

import {
  pathNodeLabel,
  PathNodePicker,
} from "@/components/dashboard/site-pages/paths/path-anchor-picker";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import {
  analyticsFilterRegistry,
  filterConditionCount,
  parseFilterDsl,
} from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { windowLabel } from "@/lib/notifications/condition-description";
import {
  isRatioMetric,
  MAX_ROLLING_HOURS,
  type MetricRuleType,
  RULE_METRICS,
  supportsSamePeriodLastWeek,
} from "@/lib/notifications/metric-condition";

import {
  conditionCompare,
  conditionForMetric,
  conditionUnit,
  conditionWindow,
  type MetricConditionForm,
  usesMinSample,
  WINDOW_PRESETS,
} from "./model";

/** Only pages are grouped, and only events are offered here. */
const NO_GROUPING = { mergeIds: false, directories: 0 } as const;
const OPERATORS = [">", ">=", "<", "<="] as const;

function Choice<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: readonly { value: Value; label: string; disabled?: boolean }[];
  onChange: (value: Value) => void;
}) {
  return (
    <Field className="min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <Select
        value={value}
        onValueChange={(next) => {
          const option = options.find((item) => item.value === next);
          if (option) onChange(option.value);
        }}
      >
        <SelectTrigger className="w-full min-w-0" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function NumberField({
  label,
  hint,
  ...input
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  min?: number;
  max?: number;
  step?: number | "any";
  onChange: (value: string) => void;
}) {
  return (
    <Field className="min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <Input
        type="number"
        aria-label={label}
        {...input}
        onChange={(event) => input.onChange(event.target.value)}
      />
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </Field>
  );
}

function filterCount(filterDsl: string): number {
  try {
    return filterConditionCount(
      parseFilterDsl(filterDsl, analyticsFilterRegistry),
    );
  } catch {
    // The filter editor explains what is wrong with it.
    return 1;
  }
}

/** One condition of a threshold or change rule. */
export function MetricConditionFields({
  type,
  index,
  condition,
  siteId,
  timeZone,
  messages,
  onChange,
  onRemove,
  onEditFilter,
}: {
  type: MetricRuleType;
  index: number;
  condition: MetricConditionForm;
  siteId: string;
  timeZone: string;
  messages: AppMessages;
  onChange: (patch: Partial<MetricConditionForm>) => void;
  /** Missing for the only condition of a rule. */
  onRemove?: () => void;
  onEditFilter: () => void;
}) {
  const copy = messages.teamManagement.notifications;
  const eventWindow = useMemo(
    () => resolveTimeWindow("30d", undefined, { timeZone }),
    [timeZone],
  );
  const unit = conditionUnit(type, condition);
  const valueLabel =
    type === "change" ? copy.changeValueLabel : copy.valueLabel;
  const filters = filterCount(condition.filterDsl);
  return (
    <div
      role="group"
      aria-label={formatI18nTemplate(copy.conditionItemTitle, {
        index: String(index + 1),
      })}
      className="space-y-3 border-l border-border pl-3"
    >
      <div className="flex min-h-5 items-center justify-between gap-3">
        <span className="text-xs font-medium text-muted-foreground">
          {formatI18nTemplate(copy.conditionItemTitle, {
            index: String(index + 1),
          })}
        </span>
        {onRemove ? (
          <Clickable
            aria-label={copy.removeCondition}
            className="text-muted-foreground hover:text-destructive"
            onClick={onRemove}
          >
            <RiDeleteBinLine className="size-4" />
          </Clickable>
        ) : null}
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Choice
          label={copy.metricLabel}
          value={condition.metric}
          options={RULE_METRICS.map((metric) => ({
            value: metric,
            label: copy.metrics[metric],
          }))}
          onChange={(metric) =>
            onChange(conditionForMetric(type, condition, metric))
          }
        />
        {condition.metric === "events" ? (
          <Field className="min-w-0">
            <FieldLabel>{copy.eventLabel}</FieldLabel>
            <PathNodePicker
              messages={messages}
              siteId={siteId}
              window={eventWindow}
              label={copy.eventLabel}
              value={condition.eventKey ? `event:${condition.eventKey}` : ""}
              display={
                condition.eventKey
                  ? pathNodeLabel(`event:${condition.eventKey}`)
                  : copy.allEvents
              }
              emptyOption={copy.allEvents}
              nodes="events"
              grouping={NO_GROUPING}
              enabled={siteId !== ""}
              className="w-full"
              onChange={(value) =>
                onChange({ eventKey: value.replace(/^event:/u, "") })
              }
            />
          </Field>
        ) : null}
        <Choice
          label={copy.windowLabel}
          value={condition.window}
          options={[
            ...WINDOW_PRESETS.map((key) => ({
              value: key as string,
              label: windowLabel(copy, key),
            })),
            { value: "custom", label: copy.customWindow },
          ]}
          onChange={(window) => onChange({ window })}
        />
        {condition.window === "custom" ? (
          <NumberField
            label={copy.windowHoursLabel}
            value={condition.windowHours}
            min={1}
            max={MAX_ROLLING_HOURS}
            onChange={(windowHours) => onChange({ windowHours })}
          />
        ) : null}
        {type === "change" ? (
          <>
            <Choice
              label={copy.compareLabel}
              value={conditionCompare(condition)}
              options={[
                { value: "previous_period", label: copy.comparePrevious },
                {
                  value: "same_period_last_week",
                  label: copy.compareLastWeek,
                  disabled: !supportsSamePeriodLastWeek(
                    conditionWindow(condition),
                  ),
                },
              ]}
              onChange={(compare) => onChange({ compare })}
            />
            <Choice
              label={copy.changeModeLabel}
              value={condition.changeMode}
              options={[
                { value: "percent", label: copy.changeModePercent },
                { value: "absolute", label: copy.changeModeAbsolute },
              ]}
              onChange={(changeMode) => onChange({ changeMode })}
            />
          </>
        ) : null}
        <Choice
          label={copy.operatorLabel}
          value={condition.operator}
          options={OPERATORS.map((value) => ({ value, label: value }))}
          onChange={(operator) => onChange({ operator })}
        />
        <NumberField
          label={
            unit
              ? formatI18nTemplate(copy.valueWithUnit, {
                  label: valueLabel,
                  unit: copy.valueUnits[unit],
                })
              : valueLabel
          }
          value={condition.value}
          step="any"
          onChange={(value) => onChange({ value })}
        />
        {usesMinSample(type, condition) ? (
          <NumberField
            label={copy.minSampleLabel}
            hint={
              isRatioMetric(condition.metric)
                ? copy.minSampleVisitsHint
                : copy.minSampleCountHint
            }
            value={condition.minSample}
            min={0}
            onChange={(minSample) => onChange({ minSample })}
          />
        ) : null}
        <Field className="min-w-0">
          <FieldLabel>{copy.filterLabel}</FieldLabel>
          <Button
            type="button"
            variant="outline"
            className="w-full justify-start font-normal"
            disabled={!siteId}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={onEditFilter}
          >
            <RiFilter2Line data-icon="inline-start" />
            <span className="min-w-0 truncate">
              {condition.filterDsl.trim()
                ? formatI18nTemplate(copy.filterCount, {
                    count: String(filters),
                  })
                : copy.filterNone}
            </span>
          </Button>
        </Field>
      </div>
    </div>
  );
}

import type { ReactNode } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Field, FieldLabel } from "@insightflare/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  fetchInsightFeed,
  insightKeys,
  saveInsightSettings,
} from "@/lib/dashboard/client/data/insights";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { INSIGHT_CATEGORIES, type InsightFeedSite } from "@/lib/insights/api";
import {
  INSIGHT_DIRECTIONS,
  INSIGHT_MOMENTS,
  type InsightDirectionChoice,
  type InsightRuleCondition,
} from "@/lib/notifications/insight-condition";

import {
  browserDefaultTimeZone,
  lateInsightSites,
  type RuleFormState,
  TIME_OPTIONS,
} from "./model";

type NotificationCopy = AppMessages["teamManagement"]["notifications"];

/** A choice needs a value; the form has an empty site for it. */
export const ALL_SITES = "all";

function Choices<Value extends string>({
  label,
  options,
  selected,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly (readonly [Value, string])[];
  readonly selected: readonly Value[];
  readonly onChange: (selected: Value[]) => void;
}) {
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-xs font-medium">{label}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {options.map(([value, text]) => (
          <label key={value} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={selected.includes(value)}
              onCheckedChange={(checked) =>
                onChange(
                  options.flatMap(([other]) =>
                    (
                      other === value
                        ? checked === true
                        : selected.includes(other)
                    )
                      ? [other]
                      : [],
                  ),
                )
              }
            />
            <span>{text}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Choice<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly options: readonly (readonly [Value, string])[];
  readonly onChange: (value: Value) => void;
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Select
        value={value}
        onValueChange={(chosen) => {
          const option = options.find(([known]) => known === chosen);
          if (option) onChange(option[0]);
        }}
      >
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([known, text]) => (
            <SelectItem key={known} value={known}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

export function InsightConditionFields({
  condition,
  messages,
  onChange,
}: {
  readonly condition: InsightRuleCondition;
  readonly messages: AppMessages;
  readonly onChange: (patch: Partial<InsightRuleCondition>) => void;
}) {
  const copy = messages.teamManagement.notifications.insight;
  return (
    <div className="space-y-5">
      <Choices
        label={copy.categories}
        options={INSIGHT_CATEGORIES.map(
          (category) =>
            [category, messages.insights.categories[category]] as const,
        )}
        selected={condition.categories}
        onChange={(categories) => onChange({ categories })}
      />
      <Choices
        label={copy.moment}
        options={INSIGHT_MOMENTS.map(
          (moment) => [moment, copy.moments[moment]] as const,
        )}
        selected={condition.moments}
        onChange={(moments) => onChange({ moments })}
      />
      <AutoResizer initial={false}>
        {condition.moments.includes("live") ? (
          <p className="text-xs leading-5 text-muted-foreground">
            {copy.liveHint}
          </p>
        ) : null}
      </AutoResizer>
      <div className="grid gap-4 md:grid-cols-2">
        <Choice<InsightDirectionChoice>
          label={copy.direction}
          value={condition.direction}
          options={INSIGHT_DIRECTIONS.map(
            (direction) => [direction, copy.directions[direction]] as const,
          )}
          onChange={(direction) => onChange({ direction })}
        />
        <Choice<"all" | "important">
          label={copy.importance}
          value={condition.importantOnly ? "important" : "all"}
          options={[
            ["all", copy.importances.all],
            ["important", copy.importances.important],
          ]}
          onChange={(value) =>
            onChange({ importantOnly: value === "important" })
          }
        />
      </div>
    </div>
  );
}

export function InsightScheduleFields({
  form,
  copy,
  timezoneField,
  onChange,
}: {
  readonly form: RuleFormState;
  readonly copy: NotificationCopy;
  readonly timezoneField: ReactNode;
  readonly onChange: (patch: Partial<RuleFormState>) => void;
}) {
  const isSoon = form.scheduleKind === "interval";
  return (
    <div className="space-y-3">
      <Choice<"daily" | "soon">
        label={copy.insight.send}
        value={isSoon ? "soon" : "daily"}
        options={[
          ["daily", copy.insight.sendDaily],
          ["soon", copy.insight.sendSoon],
        ]}
        onChange={(value) =>
          onChange(
            value === "soon"
              ? { scheduleKind: "interval", everyMinutes: "30" }
              : { scheduleKind: "daily" },
          )
        }
      />
      <AutoResizer initial duration={0.2}>
        <AutoTransition
          transitionKey={isSoon ? "soon" : "daily"}
          duration={0.18}
          type="fade"
          initial={false}
          presenceMode="wait"
        >
          <div className="space-y-3">
            {isSoon ? null : (
              <div className="grid gap-4 md:grid-cols-[11rem_minmax(0,1fr)]">
                <Choice
                  label={copy.timeLabel}
                  value={form.time}
                  options={TIME_OPTIONS.map((time) => [time, time] as const)}
                  onChange={(time) => onChange({ time })}
                />
                {timezoneField}
              </div>
            )}
            <p className="text-xs leading-5 text-muted-foreground">
              {isSoon ? copy.insight.soonHint : copy.insight.dailyHint}
            </p>
          </div>
        </AutoTransition>
      </AutoResizer>
    </div>
  );
}

/** Tells when the rule would be silent or late for some of its sites. */
export function InsightSiteHints({
  teamId,
  form,
  sites,
  copy,
}: {
  readonly teamId: string;
  readonly form: RuleFormState;
  readonly sites: readonly SiteData[];
  readonly copy: NotificationCopy["insight"];
}) {
  const queryClient = useQueryClient();
  const feed = useQuery({
    queryKey: [...insightKeys.feeds, "sites", teamId],
    queryFn: ({ signal }) =>
      fetchInsightFeed([teamId], {}, { current: true, limit: 1, signal }),
    select: (data) => data.sites,
  });
  const chosen = (feed.data ?? []).filter(
    ({ id }) => !form.siteId || id === form.siteId,
  );
  const off = chosen.filter(({ enabled }) => !enabled);
  const late = lateInsightSites(form, chosen, feed.dataUpdatedAt);
  const turnOn = useMutation({
    mutationFn: async () => {
      // One after the other: every start wakes the same task.
      for (const { id } of off)
        await saveInsightSettings(id, {
          enabled: true,
          timeZone: browserDefaultTimeZone(),
          onlySwitch: true,
        });
    },
    onError: () => toast.error(copy.turnOnFailed),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["dashboard", "insights"] }),
  });
  const namesOf = (listed: readonly InsightFeedSite[]) => ({
    sites: listed
      .map(({ id }) => sites.find((site) => site.id === id)?.name ?? id)
      .join(", "),
  });
  return (
    <AutoResizer initial={false}>
      {off.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 pb-1">
          <p className="min-w-0 text-xs leading-5 text-warning-text">
            {formatI18nTemplate(copy.offHint, namesOf(off))}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={turnOn.isPending}
            onClick={() => turnOn.mutate()}
          >
            {turnOn.isPending ? <Spinner data-icon="inline-start" /> : null}
            {copy.turnOn}
          </Button>
        </div>
      ) : null}
      {late.length > 0 ? (
        <p className="text-xs leading-5 text-warning-text">
          {formatI18nTemplate(copy.lateHint, namesOf(late))}
        </p>
      ) : null}
    </AutoResizer>
  );
}

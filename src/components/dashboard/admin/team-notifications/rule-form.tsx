import { type ReactNode, useEffect, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Clickable } from "@insightflare/ui/clickable";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiAddLine } from "@remixicon/react";

import {
  channelSeesSite,
  channelTakesType,
} from "@/components/dashboard/admin/notification-channels/model";
import type { DescribedRule } from "@/lib/ai/rule-description";
import {
  buildTimeZoneOptions,
  supportedTimeZones,
} from "@/lib/analytics/time-zone";
import { intlLocale } from "@/lib/dashboard/format";
import {
  type MemberData,
  type SiteData,
} from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { NotificationChannel } from "@/lib/notifications/edge/channel-store";
import { MAX_METRIC_CONDITIONS } from "@/lib/notifications/metric-condition";
import { cn } from "@/lib/utils";

import {
  ALL_SITES,
  InsightConditionFields,
  InsightScheduleFields,
  InsightSiteHints,
} from "./insight-rule-fields";
import { MetricConditionFields } from "./metric-condition-fields";
import {
  browserDefaultTimeZone,
  cooldownLabel,
  defaultMetricCondition,
  defaultName,
  defaultRecipientUserIds,
  formForType,
  isReportType,
  isScheduleKind,
  memberName,
  type MetricConditionForm,
  nextConditionId,
  recipientsWithLimits,
  recipientTextFromForm,
  REPORT_TYPES,
  type RuleFormState,
  type RuleFormType,
  ruleSummaryLines,
  ruleSummaryTitle,
  scheduleKindFromReportType,
  scheduleTextFromForm,
  TIME_OPTIONS,
  usesTimezone,
  WEEK_DAY_INDEXES,
} from "./model";
import { ReportSummaryField } from "./report-summary-field";
import { RuleDescriber } from "./rule-describer";
function RuleFormSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-4">
      <hr className="border-border" />
      <div>
        <h3 className="text-sm font-medium">{title}</h3>
      </div>
      {children}
    </section>
  );
}
export function RuleFormFields({
  messages,
  locale,
  teamId,
  form,
  sites,
  members,
  currentUserId,
  channels,
  channelNames,
  onCreateChannel,
  onEditChannel,
  onChange,
  onEditFilter,
  onDescribed,
}: {
  messages: AppMessages;
  locale: Locale;
  teamId: string;
  form: RuleFormState;
  sites: SiteData[];
  members: MemberData[];
  currentUserId: string;
  channels: NotificationChannel[];
  channelNames: Map<string, string>;
  onCreateChannel: () => void;
  onEditChannel: (channel: NotificationChannel) => void;
  onChange: (patch: Partial<RuleFormState>) => void;
  /** The filter editor is a dialog of its own, next to this form. */
  onEditFilter: (conditionId: string) => void;
  onDescribed: (rule: DescribedRule) => void;
}) {
  const copy = messages.teamManagement.notifications;
  const metricType = form.type === "change" ? "change" : "threshold";
  const metricRule = form.type === "threshold" || form.type === "change";
  const isInsight = form.type === "insight";
  const limited = recipientsWithLimits(form, members);
  const timeZones = useMemo(() => supportedTimeZones(), []);
  const timeZoneOptionTimestamp = useMemo(() => Date.now(), []);
  const [localTimeZone, setLocalTimeZone] = useState("UTC");
  useEffect(() => {
    setLocalTimeZone(browserDefaultTimeZone());
  }, []);
  const timeZoneOptions = useMemo(
    () =>
      buildTimeZoneOptions({
        locale: intlLocale(locale),
        supported: timeZones,
        selected: form.timezone,
        active: form.timezone,
        browser: localTimeZone,
        timestampMs: timeZoneOptionTimestamp,
      }),
    [form.timezone, locale, localTimeZone, timeZoneOptionTimestamp, timeZones],
  );
  const selectedSite = useMemo(
    () => sites.find((site) => site.id === form.siteId),
    [form.siteId, sites],
  );
  const memberByUserId = useMemo(
    () => new Map(members.map((member) => [member.userId, member])),
    [members],
  );
  const namePlaceholder = defaultName(copy, form.type, selectedSite);

  function updateCondition(id: string, patch: Partial<MetricConditionForm>) {
    onChange({
      conditions: form.conditions.map((condition) =>
        condition.id === id ? { ...condition, ...patch } : condition,
      ),
    });
  }

  function addCondition() {
    onChange({
      conditions: [
        ...form.conditions,
        defaultMetricCondition(metricType, nextConditionId(form.conditions)),
      ],
    });
  }

  function removeCondition(id: string) {
    if (form.conditions.length <= 1) return;
    onChange({
      conditions: form.conditions.filter((condition) => condition.id !== id),
    });
  }

  function toggleRecipientUser(userId: string, checked: boolean) {
    onChange({
      recipientUserIds: checked
        ? Array.from(new Set([...form.recipientUserIds, userId]))
        : form.recipientUserIds.filter(
            (selectedUserId) => selectedUserId !== userId,
          ),
    });
  }

  const timezoneField = (
    <Field className="min-w-0">
      <FieldLabel>{copy.timezoneLabel}</FieldLabel>
      <Select
        value={form.timezone}
        onValueChange={(timezone) => onChange({ timezone })}
      >
        <SelectTrigger className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-80">
          {timeZoneOptions.map((timeZone) => (
            <SelectItem key={timeZone.value} value={timeZone.value}>
              {timeZone.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );

  const summaryLines = ruleSummaryLines(
    copy,
    messages.conditionDescription,
    form,
    messages.insights.categories,
  );

  return (
    <div className="space-y-5">
      {form.id ? null : (
        <RuleDescriber
          teamId={teamId}
          locale={locale}
          messages={messages}
          sites={sites}
          onDescribed={onDescribed}
        />
      )}
      <Field>
        <FieldLabel>{copy.ruleTypeLabel}</FieldLabel>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {(
            [
              "report",
              "insight",
              "milestone",
              "threshold",
              "change",
              "health",
            ] as RuleFormType[]
          ).map((type) => (
            <button
              key={type}
              type="button"
              className={cn(
                "min-h-16 border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
                form.type === type
                  ? "border-primary bg-primary/8 text-foreground"
                  : "border-border bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
              onClick={() => onChange(formForType(form, type, sites))}
            >
              <span className="block font-medium text-foreground">
                {copy.ruleTypes[type]}
              </span>
              <span className="mt-1 block leading-4">
                {copy.ruleTypeDescriptions[type]}
              </span>
            </button>
          ))}
        </div>
      </Field>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-5">
          <RuleFormSection title={copy.ruleInfoSection}>
            <div className="grid gap-4 md:grid-cols-2">
              <Field>
                <FieldLabel>{copy.siteLabel}</FieldLabel>
                <Select
                  value={form.siteId || (isInsight ? ALL_SITES : "")}
                  onValueChange={(siteId) =>
                    onChange({ siteId: siteId === ALL_SITES ? "" : siteId })
                  }
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={copy.chooseSite} />
                  </SelectTrigger>
                  <SelectContent>
                    {isInsight ? (
                      <SelectItem value={ALL_SITES}>
                        {copy.insight.allSites}
                      </SelectItem>
                    ) : null}
                    {sites.map((site) => (
                      <SelectItem key={site.id} value={site.id}>
                        {site.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {isInsight && !form.siteId ? (
                  <p className="text-xs leading-5 text-muted-foreground">
                    {copy.insight.allSitesHint}
                  </p>
                ) : null}
              </Field>
              <Field>
                <FieldLabel>{copy.nameLabel}</FieldLabel>
                <Input
                  value={form.name}
                  placeholder={namePlaceholder}
                  maxLength={160}
                  onChange={(event) => onChange({ name: event.target.value })}
                />
              </Field>
            </div>
            {isInsight ? (
              <InsightSiteHints
                teamId={teamId}
                form={form}
                sites={sites}
                copy={copy.insight}
              />
            ) : null}
          </RuleFormSection>

          <RuleFormSection title={copy.conditionSection}>
            <AutoResizer initial duration={0.2}>
              <AutoTransition
                transitionKey={form.type}
                duration={0.18}
                type="fade"
                initial={false}
                presenceMode="wait"
              >
                {form.type === "report" ? (
                  <div key="report" className="grid gap-4 md:grid-cols-3">
                    <Field>
                      <FieldLabel>{copy.reportPeriodLabel}</FieldLabel>
                      <Select
                        value={form.reportType}
                        onValueChange={(value) => {
                          if (isReportType(value)) {
                            onChange({
                              reportType: value,
                              scheduleKind: scheduleKindFromReportType(value),
                            });
                          }
                        }}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {REPORT_TYPES.map((type) => (
                            <SelectItem key={type} value={type}>
                              {copy.reportPeriods[type]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <div className="md:col-span-3">
                      <ReportSummaryField
                        teamId={teamId}
                        copy={messages.aiReports}
                        checked={form.aiSummary}
                        onChange={(aiSummary) => onChange({ aiSummary })}
                      />
                    </div>
                  </div>
                ) : form.type === "insight" ? (
                  <InsightConditionFields
                    key="insight"
                    condition={form.insight}
                    messages={messages}
                    onChange={(patch) =>
                      onChange({ insight: { ...form.insight, ...patch } })
                    }
                  />
                ) : form.type === "milestone" ? (
                  <div key="milestone" className="grid gap-4 md:grid-cols-3">
                    <Field>
                      <FieldLabel>{copy.metricLabel}</FieldLabel>
                      <Select
                        value={form.metric}
                        onValueChange={(value) => {
                          if (
                            value === "views" ||
                            value === "visitors" ||
                            value === "sessions"
                          ) {
                            onChange({ metric: value });
                          }
                        }}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="views">
                            {copy.metrics.views}
                          </SelectItem>
                          <SelectItem value="visitors">
                            {copy.metrics.visitors}
                          </SelectItem>
                          <SelectItem value="sessions">
                            {copy.metrics.sessions}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field>
                      <FieldLabel>{copy.milestoneEveryLabel}</FieldLabel>
                      <Input
                        type="number"
                        min={1}
                        value={form.milestoneStep}
                        onChange={(event) =>
                          onChange({ milestoneStep: event.target.value })
                        }
                      />
                    </Field>
                  </div>
                ) : form.type === "threshold" || form.type === "change" ? (
                  <div key={form.type} className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-3">
                      <Field>
                        <FieldLabel>{copy.matchLabel}</FieldLabel>
                        <Select
                          value={form.combinator}
                          onValueChange={(value) => {
                            if (value === "all" || value === "any") {
                              onChange({ combinator: value });
                            }
                          }}
                        >
                          <SelectTrigger className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="all">{copy.matchAll}</SelectItem>
                            <SelectItem value="any">{copy.matchAny}</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                    </div>

                    <AutoResizer initial duration={0.2}>
                      <div className="space-y-5">
                        {form.conditions.map((condition, index) => (
                          <MetricConditionFields
                            key={condition.id}
                            type={metricType}
                            index={index}
                            condition={condition}
                            siteId={form.siteId}
                            timeZone={form.timezone}
                            messages={messages}
                            onChange={(patch) =>
                              updateCondition(condition.id, patch)
                            }
                            onRemove={
                              form.conditions.length > 1
                                ? () => removeCondition(condition.id)
                                : undefined
                            }
                            onEditFilter={() => onEditFilter(condition.id)}
                          />
                        ))}
                      </div>
                    </AutoResizer>

                    <Button
                      type="button"
                      variant="outline"
                      disabled={form.conditions.length >= MAX_METRIC_CONDITIONS}
                      onClick={addCondition}
                    >
                      <RiAddLine data-icon="inline-start" />
                      <span>{copy.addCondition}</span>
                    </Button>
                  </div>
                ) : (
                  <div key="health" className="grid gap-4 md:grid-cols-3">
                    <Field>
                      <FieldLabel>{copy.noDataHoursLabel}</FieldLabel>
                      <Input
                        type="number"
                        min={1}
                        value={form.hours}
                        onChange={(event) =>
                          onChange({ hours: event.target.value })
                        }
                      />
                    </Field>
                  </div>
                )}
              </AutoTransition>
            </AutoResizer>
          </RuleFormSection>

          <RuleFormSection
            title={
              form.type === "report" || isInsight
                ? copy.sendScheduleSection
                : copy.checkSection
            }
          >
            {isInsight ? (
              <InsightScheduleFields
                form={form}
                copy={copy}
                timezoneField={timezoneField}
                onChange={onChange}
              />
            ) : (
              <div className="space-y-4">
                <div className="grid gap-4 md:grid-cols-[11rem_minmax(0,1fr)]">
                  <Field>
                    <FieldLabel>{copy.scheduleLabel}</FieldLabel>
                    <Select
                      value={form.scheduleKind}
                      onValueChange={(value) => {
                        if (isScheduleKind(value)) {
                          onChange({
                            scheduleKind: value,
                            ...(form.type === "report" && isReportType(value)
                              ? { reportType: value }
                              : {}),
                          });
                        }
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="daily">
                          {copy.scheduleKinds.daily}
                        </SelectItem>
                        <SelectItem value="weekly">
                          {copy.scheduleKinds.weekly}
                        </SelectItem>
                        <SelectItem value="monthly">
                          {copy.scheduleKinds.monthly}
                        </SelectItem>
                        <SelectItem value="quarterly">
                          {copy.scheduleKinds.quarterly}
                        </SelectItem>
                        <SelectItem value="yearly">
                          {copy.scheduleKinds.yearly}
                        </SelectItem>
                        <SelectItem value="interval">
                          {copy.scheduleKinds.interval}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>

                  <AutoResizer initial duration={0.2}>
                    <AutoTransition
                      transitionKey={form.scheduleKind}
                      duration={0.18}
                      type="fade"
                      initial={false}
                      presenceMode="wait"
                    >
                      {form.scheduleKind !== "interval" ? (
                        <div
                          key="calendar-primary"
                          className="grid gap-4 md:grid-cols-[11rem_minmax(0,1fr)]"
                        >
                          <Field>
                            <FieldLabel>{copy.timeLabel}</FieldLabel>
                            <Select
                              value={form.time}
                              onValueChange={(time) => onChange({ time })}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="max-h-80">
                                {TIME_OPTIONS.map((time) => (
                                  <SelectItem key={time} value={time}>
                                    {time}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </Field>
                          {timezoneField}
                        </div>
                      ) : (
                        <div
                          key="interval-primary"
                          className="grid gap-4 md:grid-cols-[11rem_minmax(0,1fr)]"
                        >
                          <Field>
                            <FieldLabel>{copy.intervalLabel}</FieldLabel>
                            <Select
                              value={form.everyMinutes}
                              onValueChange={(everyMinutes) =>
                                onChange({ everyMinutes })
                              }
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="30">
                                  {copy.intervalOptions.every30Minutes}
                                </SelectItem>
                                <SelectItem value="60">
                                  {copy.intervalOptions.everyHour}
                                </SelectItem>
                                <SelectItem value="360">
                                  {copy.intervalOptions.every6Hours}
                                </SelectItem>
                                <SelectItem value="720">
                                  {copy.intervalOptions.every12Hours}
                                </SelectItem>
                                <SelectItem value="1440">
                                  {copy.intervalOptions.everyDay}
                                </SelectItem>
                                <SelectItem value="10080">
                                  {copy.intervalOptions.every7Days}
                                </SelectItem>
                                <SelectItem value="43200">
                                  {copy.intervalOptions.every30Days}
                                </SelectItem>
                              </SelectContent>
                            </Select>
                          </Field>
                          {usesTimezone(form) ? timezoneField : null}
                        </div>
                      )}
                    </AutoTransition>
                  </AutoResizer>
                </div>

                <AutoResizer initial duration={0.2}>
                  <AutoTransition
                    transitionKey={form.scheduleKind}
                    duration={0.18}
                    type="fade"
                    initial={false}
                    presenceMode="wait"
                  >
                    {form.scheduleKind !== "interval" ? (
                      form.scheduleKind === "weekly" ? (
                        <div
                          key="weekly"
                          className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
                        >
                          <Field>
                            <FieldLabel>{copy.dayLabel}</FieldLabel>
                            <Select
                              value={form.dayOfWeek}
                              onValueChange={(dayOfWeek) =>
                                onChange({ dayOfWeek })
                              }
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {WEEK_DAY_INDEXES.map((index) => (
                                  <SelectItem key={index} value={String(index)}>
                                    {copy.weekDays[index]}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </Field>
                        </div>
                      ) : form.scheduleKind === "monthly" ||
                        form.scheduleKind === "quarterly" ? (
                        <div
                          key="month-day"
                          className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
                        >
                          <Field>
                            <FieldLabel>{copy.dayOfMonthLabel}</FieldLabel>
                            <Input
                              type="number"
                              min={1}
                              max={31}
                              value={form.dayOfMonth}
                              onChange={(event) =>
                                onChange({
                                  dayOfMonth: event.target.value,
                                })
                              }
                            />
                          </Field>
                        </div>
                      ) : form.scheduleKind === "yearly" ? (
                        <div
                          key="yearly"
                          className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
                        >
                          <Field>
                            <FieldLabel>{copy.monthLabel}</FieldLabel>
                            <Input
                              type="number"
                              min={1}
                              max={12}
                              value={form.month}
                              onChange={(event) =>
                                onChange({ month: event.target.value })
                              }
                            />
                          </Field>
                          <Field>
                            <FieldLabel>{copy.dayOfMonthLabel}</FieldLabel>
                            <Input
                              type="number"
                              min={1}
                              max={31}
                              value={form.dayOfMonth}
                              onChange={(event) =>
                                onChange({
                                  dayOfMonth: event.target.value,
                                })
                              }
                            />
                          </Field>
                        </div>
                      ) : (
                        <div key="empty-schedule-details" className="h-0" />
                      )
                    ) : (
                      <div key="interval-details" className="h-0" />
                    )}
                  </AutoTransition>
                </AutoResizer>
              </div>
            )}
          </RuleFormSection>

          <RuleFormSection title={copy.deliverySection}>
            <div className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <Field>
                  <FieldLabel>{copy.recipientKindLabel}</FieldLabel>
                  <Select
                    value={form.recipientKind}
                    onValueChange={(value) => {
                      if (
                        value === "preset" ||
                        value === "custom" ||
                        value === "channels"
                      ) {
                        onChange({
                          recipientKind: value,
                          recipientUserIds:
                            value === "custom" &&
                            form.recipientUserIds.length === 0
                              ? defaultRecipientUserIds(members, currentUserId)
                              : form.recipientUserIds,
                        });
                      }
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="preset">
                        {copy.recipientKinds.preset}
                      </SelectItem>
                      <SelectItem value="custom">
                        {copy.recipientKinds.custom}
                      </SelectItem>
                      <SelectItem value="channels">
                        {copy.recipientKinds.channels}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                {form.recipientKind === "preset" ? (
                  <Field>
                    <FieldLabel>{copy.recipientPresetLabel}</FieldLabel>
                    <Select
                      value={form.recipientPreset}
                      onValueChange={(value) => {
                        if (
                          value === "creator" ||
                          value === "team_admins" ||
                          value === "all_team_members"
                        ) {
                          onChange({ recipientPreset: value });
                        }
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="creator">
                          {copy.recipientModes.creator}
                        </SelectItem>
                        <SelectItem value="team_admins">
                          {copy.recipientModes.team_admins}
                        </SelectItem>
                        <SelectItem value="all_team_members">
                          {copy.recipientModes.all_team_members}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}
              </div>

              <AutoResizer initial duration={0.2}>
                <AutoTransition
                  className="pb-1"
                  transitionKey={form.recipientKind}
                  duration={0.18}
                  type="fade"
                  initial={false}
                  presenceMode="wait"
                >
                  {form.recipientKind === "custom" ? (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {members.length > 0 ? (
                        members.map((member) => (
                          <label
                            key={member.userId}
                            className="flex min-w-0 items-start gap-3 border px-3 py-2 text-sm"
                          >
                            <Checkbox
                              checked={form.recipientUserIds.includes(
                                member.userId,
                              )}
                              onCheckedChange={(checked) =>
                                toggleRecipientUser(member.userId, !!checked)
                              }
                            />
                            <span className="min-w-0">
                              <span className="block truncate font-medium">
                                {memberName(member)}
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {member.email}
                              </span>
                            </span>
                          </label>
                        ))
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {copy.noTeamMembers}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="h-1" />
                  )}
                </AutoTransition>
              </AutoResizer>
              {limited.length > 0 ? (
                <p className="text-xs leading-5 text-warning-text">
                  {formatI18nTemplate(
                    form.siteId
                      ? copy.recipientsWithoutAccess
                      : copy.recipientsWithSomeAccess,
                    { names: limited.map(memberName).join(", ") },
                  )}
                </p>
              ) : null}

              {/* Room for focus rings, which the resizer would cut off. */}
              <AutoResizer duration={0.2} className="-mx-1">
                <Field className="px-1 py-0.5">
                  <FieldLabel>{copy.teamChannels}</FieldLabel>
                  <FieldDescription>{copy.teamChannelsHint}</FieldDescription>
                  {channels.length > 0 ? (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {channels.map((channel) => {
                        const chosen = form.channelIds.includes(channel.id);
                        const seen = channelSeesSite(channel, form.siteId);
                        const taken = channelTakesType(channel, form.type);
                        const note = !seen
                          ? copy.channelWithoutSite
                          : !taken
                            ? copy.channelSkipsType
                            : channel.scope.severities
                              ? copy.channelSomeSeverities
                              : "";
                        return (
                          <div
                            key={channel.id}
                            className="min-w-0 border px-3 py-2 text-sm"
                          >
                            <label className="flex min-w-0 items-center gap-3">
                              <Checkbox
                                checked={chosen}
                                // A chosen one can still be taken out.
                                disabled={!chosen && (!seen || !taken)}
                                onCheckedChange={(checked) =>
                                  onChange({
                                    channelIds: checked
                                      ? [...form.channelIds, channel.id]
                                      : form.channelIds.filter(
                                          (id) => id !== channel.id,
                                        ),
                                  })
                                }
                              />
                              <span className="min-w-0">
                                <span className="block truncate">
                                  {channel.name}
                                </span>
                                <AutoTransition
                                  as="span"
                                  className="block"
                                  transitionKey={note}
                                  duration={0.18}
                                  initial={false}
                                >
                                  {note ? (
                                    <span className="block text-xs text-warning-text">
                                      {note}
                                    </span>
                                  ) : null}
                                </AutoTransition>
                              </span>
                            </label>
                            <AutoResizer duration={0.2}>
                              <AutoTransition
                                transitionKey={seen && taken ? "fine" : "fix"}
                                duration={0.18}
                                initial={false}
                              >
                                {seen && taken ? null : (
                                  <Clickable
                                    className="block pt-1 pl-7 text-xs underline"
                                    onClick={() => onEditChannel(channel)}
                                  >
                                    {copy.adjustChannel}
                                  </Clickable>
                                )}
                              </AutoTransition>
                            </AutoResizer>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="self-start"
                    onClick={onCreateChannel}
                  >
                    <RiAddLine data-icon="inline-start" />
                    {copy.newChannel}
                  </Button>
                </Field>
              </AutoResizer>
            </div>

            {metricRule ? (
              <Field>
                <FieldLabel>{copy.repeatLabel}</FieldLabel>
                <Select
                  value={form.repeat}
                  onValueChange={(value) => {
                    if (value === "cooldown" || value === "after_recovery") {
                      onChange({ repeat: value });
                    }
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="after_recovery">
                      {copy.repeatModes.after_recovery}
                    </SelectItem>
                    <SelectItem value="cooldown">
                      {copy.repeatModes.cooldown}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}

            {isInsight ? null : (
              <div className="space-y-2">
                <Field>
                  <FieldLabel>{copy.cooldownLabel}</FieldLabel>
                  <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
                    <Input
                      type="number"
                      min={0}
                      value={form.cooldownValue}
                      onChange={(event) =>
                        onChange({ cooldownValue: event.target.value })
                      }
                    />
                    <Select
                      value={form.cooldownUnit}
                      onValueChange={(value) => {
                        if (
                          value === "minutes" ||
                          value === "hours" ||
                          value === "days"
                        ) {
                          onChange({ cooldownUnit: value });
                        }
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="minutes">
                          {copy.cooldownUnits.minutes}
                        </SelectItem>
                        <SelectItem value="hours">
                          {copy.cooldownUnits.hours}
                        </SelectItem>
                        <SelectItem value="days">
                          {copy.cooldownUnits.days}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </Field>
                <p className="text-xs leading-5 text-muted-foreground">
                  {metricRule && form.repeat === "after_recovery"
                    ? copy.cooldownAfterRecovery
                    : copy.cooldownDescription}
                </p>
              </div>
            )}
          </RuleFormSection>
        </div>

        <aside className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <div className="space-y-4 border bg-muted/20 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium">{copy.summarySection}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {copy.liveSummaryDescription}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Checkbox
                  checked={form.enabled}
                  onCheckedChange={(checked) =>
                    onChange({ enabled: !!checked })
                  }
                  aria-label={copy.enabledLabel}
                />
                <span className="text-xs text-muted-foreground">
                  {copy.enabledHint}
                </span>
              </div>
            </div>

            <AutoResizer initial duration={0.2}>
              <AutoTransition
                transitionKey={[
                  form.type,
                  form.siteId,
                  form.recipientKind,
                  form.recipientPreset,
                  form.recipientUserIds.join(","),
                  form.channelIds.join(","),
                  form.scheduleKind,
                  form.reportType,
                  form.combinator,
                  form.repeat,
                  summaryLines.join("|"),
                ].join(":")}
                duration={0.18}
                type="fade"
                initial={false}
                presenceMode="wait"
              >
                <div className="space-y-4 text-sm">
                  <div>
                    <p className="text-xs text-muted-foreground">
                      {copy.nameLabel}
                    </p>
                    <p className="mt-1 break-words font-medium">
                      {form.name.trim() || namePlaceholder}
                    </p>
                  </div>
                  <div className="grid gap-3 text-xs">
                    <div>
                      <p className="text-muted-foreground">{copy.siteLabel}</p>
                      <p className="mt-1 text-foreground">
                        {selectedSite
                          ? `${selectedSite.name} (${selectedSite.domain})`
                          : isInsight
                            ? copy.insight.allSites
                            : copy.chooseSite}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {copy.scheduleSection}
                      </p>
                      <p className="mt-1 text-foreground">
                        {scheduleTextFromForm(
                          copy,
                          form,
                          timeZoneOptionTimestamp,
                        )}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {copy.recipientLabel}
                      </p>
                      <p className="mt-1 text-foreground">
                        {recipientTextFromForm(
                          copy,
                          form,
                          memberByUserId,
                          channelNames,
                        )}
                      </p>
                    </div>
                    {metricRule ? (
                      <div>
                        <p className="text-muted-foreground">
                          {copy.repeatLabel}
                        </p>
                        <p className="mt-1 text-foreground">
                          {copy.repeatModes[form.repeat]}
                        </p>
                      </div>
                    ) : null}
                    {isInsight ? null : (
                      <div>
                        <p className="text-muted-foreground">
                          {copy.cooldownLabel}
                        </p>
                        <p className="mt-1 text-foreground">
                          {cooldownLabel(copy, form)}
                        </p>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    <p
                      className={
                        form.type === "report"
                          ? "text-xs text-muted-foreground"
                          : undefined
                      }
                    >
                      {ruleSummaryTitle(copy, form, timeZoneOptionTimestamp)}
                    </p>
                    {summaryLines.length > 0 ? (
                      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                        {summaryLines.map((line, index) => (
                          <li key={`${line}-${index}`}>{line}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </div>
              </AutoTransition>
            </AutoResizer>
          </div>
        </aside>
      </div>
    </div>
  );
}

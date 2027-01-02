import type {
  DescribedRule,
  DescribedSettings,
} from "@/lib/ai/rule-description";
import {
  formatUtcOffset,
  timeZoneOffsetMinutes,
} from "@/lib/analytics/time-zone";
import { shortDateTime } from "@/lib/dashboard/format";
import type { TeamNotificationsInitialData } from "@/lib/dashboard/management-data";
import { browserTimeZone } from "@/lib/dashboard/time-zone";
import {
  type MemberData,
  type NotificationRuleData,
  type NotificationRuleEvaluationData,
  type SiteData,
} from "@/lib/dashboard-api/client/edge";
import {
  eventKey,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { INSIGHT_CATEGORIES, type InsightFeedSite } from "@/lib/insights/api";
import { dueInsightDay, insightDayAt } from "@/lib/insights/calendar";
import {
  describeMetricCondition,
  describeNotificationFormConditions,
  describeNotificationRuleCondition,
} from "@/lib/notifications/condition-description";
import {
  type InsightRuleCondition,
  isInsightRule,
  readInsightCondition,
} from "@/lib/notifications/insight-condition";
import {
  type ChangeMode,
  type ConditionCombinator,
  type ConditionOperator,
  DEFAULT_MIN_SAMPLE,
  isMetricRuleType,
  isRatioMetric,
  type MetricCondition,
  type MetricRuleCondition,
  type MetricRuleType,
  type MetricWindow,
  metricWindowKey,
  MIN_FILTERED_INTERVAL_MINUTES,
  NOTIFICATION_CONDITION_VERSION,
  readMetricRuleCondition,
  type RepeatPolicy,
  rollingHoursFromKey,
  type RuleMetric,
  supportsSamePeriodLastWeek,
} from "@/lib/notifications/metric-condition";
import { computeNextNotificationRunAt } from "@/lib/notifications/schedule";
export interface TeamNotificationsClientProps {
  locale: Locale;
  messages: AppMessages;
  teamId: string;
  teamSlug: string;
  currentUserId: string;
  initialData?: TeamNotificationsInitialData | null;
  deferredData?: Promise<TeamNotificationsInitialData | null> | null;
}
export type RuleFormType =
  "report" | "insight" | "milestone" | "threshold" | "change" | "health";
/** "channels" tells no member. */
type RecipientKind = "preset" | "custom" | "channels";
type RecipientPreset = "creator" | "team_admins" | "all_team_members";
type ScheduleKind =
  "daily" | "weekly" | "monthly" | "quarterly" | "yearly" | "interval";
type ReportType = "daily" | "weekly" | "monthly" | "quarterly" | "yearly";
type MetricName = "views" | "visitors" | "sessions";
type CooldownUnit = "minutes" | "hours" | "days";
export interface MetricConditionForm {
  id: string;
  metric: RuleMetric;
  /** `custom:<name>` or `system:<name>`; every event when empty. */
  eventKey: string;
  filterDsl: string;
  /** One of `WINDOW_PRESETS`, or "custom" for `windowHours`. */
  window: string;
  windowHours: string;
  compare: "previous_period" | "same_period_last_week";
  changeMode: ChangeMode;
  operator: ConditionOperator;
  value: string;
  minSample: string;
}
/** Windows offered by name; any other number of hours is typed in. */
export const WINDOW_PRESETS = [
  "last_1h",
  "last_6h",
  "last_24h",
  "last_72h",
  "last_168h",
  "last_720h",
  "yesterday",
  "previous_week",
  "previous_month",
] as const;
export interface RuleFormState {
  id: string;
  name: string;
  type: RuleFormType;
  siteId: string;
  enabled: boolean;
  recipientKind: RecipientKind;
  recipientPreset: RecipientPreset;
  recipientUserIds: string[];
  /** Team channels told besides the members. */
  channelIds: string[];
  scheduleKind: ScheduleKind;
  reportType: ReportType;
  /** Whether reports start with sentences from a model. */
  aiSummary: boolean;
  time: string;
  timezone: string;
  dayOfWeek: string;
  dayOfMonth: string;
  month: string;
  everyMinutes: string;
  combinator: ConditionCombinator;
  conditions: MetricConditionForm[];
  metric: MetricName;
  milestoneStep: string;
  cooldownValue: string;
  cooldownUnit: CooldownUnit;
  repeat: RepeatPolicy;
  hours: string;
  insight: InsightRuleCondition;
}
export function defaultMetricCondition(
  type: MetricRuleType = "threshold",
  id = "condition-1",
): MetricConditionForm {
  return {
    id,
    metric: "visitors",
    eventKey: "",
    filterDsl: "",
    window: type === "change" ? "last_24h" : "last_1h",
    windowHours: "48",
    compare: "previous_period",
    changeMode: "percent",
    operator: ">=",
    value: defaultValue(type, "visitors"),
    minSample: String(DEFAULT_MIN_SAMPLE),
  };
}
function defaultValue(type: MetricRuleType, metric: RuleMetric): string {
  if (type === "change") return "50";
  if (metric === "bounceRate") return "70";
  return metric === "avgDuration" ? "60" : "1000";
}
/** A number means something else in another unit, so it starts over. */
export function conditionForMetric(
  type: MetricRuleType,
  condition: MetricConditionForm,
  metric: RuleMetric,
): MetricConditionForm {
  const unit = (item: RuleMetric) => (isRatioMetric(item) ? item : "count");
  const sameUnit =
    unit(metric) === unit(condition.metric) ||
    (type === "change" && condition.changeMode === "percent");
  return {
    ...condition,
    metric,
    value: sameUnit ? condition.value : defaultValue(type, metric),
  };
}
/** The unit of the number a condition compares with. */
export function conditionUnit(
  type: MetricRuleType,
  condition: MetricConditionForm,
): "percent" | "percentagePoints" | "seconds" | null {
  if (type === "change" && condition.changeMode === "percent") return "percent";
  if (condition.metric === "bounceRate") {
    return type === "change" ? "percentagePoints" : "percent";
  }
  return condition.metric === "avgDuration" ? "seconds" : null;
}
/** Counts in a threshold need no minimum: a small count is the answer. */
export function usesMinSample(
  type: MetricRuleType,
  condition: MetricConditionForm,
): boolean {
  return type === "change" || isRatioMetric(condition.metric);
}
export function conditionWindow(
  condition: Pick<MetricConditionForm, "window" | "windowHours">,
): MetricWindow {
  if (condition.window === "yesterday")
    return { kind: "previous", unit: "day" };
  if (condition.window === "previous_week") {
    return { kind: "previous", unit: "week" };
  }
  if (condition.window === "previous_month") {
    return { kind: "previous", unit: "month" };
  }
  return {
    kind: "rolling",
    hours:
      rollingHoursFromKey(condition.window) ??
      formNumber(condition.windowHours),
  };
}
/** Last week is not offered for windows that do not fit in a week. */
export function conditionCompare(
  condition: MetricConditionForm,
): MetricConditionForm["compare"] {
  return supportsSamePeriodLastWeek(conditionWindow(condition))
    ? condition.compare
    : "previous_period";
}
/** Days start at midnight somewhere, so these windows need a time zone. */
export function usesTimezone(form: RuleFormState): boolean {
  return (
    isMetricRuleType(form.type) &&
    form.conditions.some(
      (condition) =>
        conditionWindow(condition).kind === "previous" ||
        (form.type === "change" &&
          conditionCompare(condition) === "same_period_last_week"),
    )
  );
}
/** An empty field is a mistake, not a zero. */
function formNumber(value: string): number {
  return value.trim() ? Number(value) : Number.NaN;
}
export const EMPTY_FORM: RuleFormState = {
  id: "",
  name: "",
  type: "report",
  siteId: "",
  enabled: true,
  recipientKind: "preset",
  recipientPreset: "creator",
  recipientUserIds: [],
  channelIds: [],
  scheduleKind: "daily",
  reportType: "daily",
  aiSummary: false,
  time: "08:00",
  timezone: "UTC",
  dayOfWeek: "1",
  dayOfMonth: "1",
  month: "1",
  everyMinutes: "60",
  combinator: "all",
  conditions: [defaultMetricCondition()],
  metric: "visitors",
  milestoneStep: "1000",
  cooldownValue: "6",
  cooldownUnit: "hours",
  repeat: "after_recovery",
  hours: "12",
  insight: {
    check: "insight",
    // Discoveries are for reading, unless a rule asks for them.
    categories: INSIGHT_CATEGORIES.filter((each) => each !== "discovery"),
    direction: "both",
    importantOnly: false,
    moments: ["live", "new"],
  },
};
/** The day before has usually been analyzed by then. */
const INSIGHT_TIME = "09:00";
/** What another type starts with, as far as the present values do not fit. */
export function formForType(
  form: RuleFormState,
  type: RuleFormType,
  sites: readonly SiteData[],
): Partial<RuleFormState> {
  if (type === form.type) return {};
  if (type === "insight")
    return {
      type,
      siteId: "",
      scheduleKind: "daily",
      time: INSIGHT_TIME,
      everyMinutes: "30",
    };
  return {
    type,
    conditions: conditionsForType(type, form.conditions),
    scheduleKind:
      type === "report"
        ? scheduleKindFromReportType(form.reportType)
        : "interval",
    ...(form.type === "insight"
      ? {
          time: EMPTY_FORM.time,
          everyMinutes: EMPTY_FORM.everyMinutes,
          // Only insights can be about all sites.
          siteId: form.siteId || (sites[0]?.id ?? ""),
        }
      : {}),
  };
}
export function hasBlankNumbers(settings: DescribedSettings): boolean {
  if (settings.type === "threshold" || settings.type === "change")
    return settings.conditions.some(({ value }) => value === null);
  if (settings.type === "health") return settings.hours === null;
  return settings.type === "milestone" && settings.step === null;
}
/** Numbers that a sentence did not give stay empty, and have to be filled in. */
const formText = (value: number | null) =>
  value === null ? "" : String(value);
/** The form after a sentence was described; the rest of it stays as it is. */
export function formFromDescription(
  form: RuleFormState,
  { settings, siteId }: DescribedRule,
  sites: readonly SiteData[],
): RuleFormState {
  if (!settings) return form;
  const next: RuleFormState = {
    ...form,
    ...formForType(form, settings.type, sites),
  };
  if (siteId && sites.some((site) => site.id === siteId)) next.siteId = siteId;
  if ("conditions" in settings) {
    const { type } = settings;
    return {
      ...next,
      combinator: settings.combinator,
      conditions: settings.conditions.map(
        ({ window, value, ...condition }, index) => {
          const isPreset = WINDOW_PRESETS.some((item) => item === window);
          const defaults = defaultMetricCondition(
            type,
            // A filter that is being edited still finds its condition.
            form.conditions[index]?.id ?? `${nextConditionId([])}-${index}`,
          );
          return {
            ...defaults,
            ...condition,
            value: formText(value),
            window: isPreset ? window : "custom",
            windowHours: String(
              rollingHoursFromKey(window) ?? defaults.windowHours,
            ),
          };
        },
      ),
    };
  }
  if (settings.type === "health")
    return { ...next, hours: formText(settings.hours) };
  if (settings.type === "milestone")
    return {
      ...next,
      metric: settings.metric,
      milestoneStep: formText(settings.step),
    };
  const time = settings.time ?? next.time;
  if (settings.type === "insight")
    return {
      ...next,
      siteId: siteId ? next.siteId : "",
      time,
      scheduleKind: settings.time ? "daily" : next.scheduleKind,
      insight: { ...next.insight, importantOnly: settings.importantOnly },
    };
  return {
    ...next,
    time,
    reportType: settings.reportType,
    scheduleKind: scheduleKindFromReportType(settings.reportType),
    dayOfWeek: String(settings.dayOfWeek ?? next.dayOfWeek),
    dayOfMonth: String(settings.dayOfMonth ?? next.dayOfMonth),
  };
}
export const TIME_OPTIONS = Array.from({ length: 48 }, (_, index) => {
  const hour = Math.floor(index / 2);
  const minute = index % 2 === 0 ? "00" : "30";
  return `${String(hour).padStart(2, "0")}:${minute}`;
});
export const REPORT_TYPES: ReportType[] = [
  "daily",
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
];
export const WEEK_DAY_INDEXES = [0, 1, 2, 3, 4, 5, 6] as const;
export function scheduleKindFromReportType(
  reportType: ReportType,
): ScheduleKind {
  return reportType;
}
export const isInsightRuleData = (
  rule: Pick<NotificationRuleData, "type" | "condition">,
) => isInsightRule(rule.type, rule.condition);
function isRuleFormType(value: string): value is RuleFormType {
  return (
    value === "report" ||
    value === "milestone" ||
    value === "threshold" ||
    value === "change" ||
    value === "health"
  );
}
export function isScheduleKind(value: unknown): value is ScheduleKind {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "monthly" ||
    value === "quarterly" ||
    value === "yearly" ||
    value === "interval"
  );
}
export function isReportType(value: unknown): value is ReportType {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "monthly" ||
    value === "quarterly" ||
    value === "yearly"
  );
}
function firstCondition(
  condition: Record<string, unknown>,
): Record<string, unknown> {
  const candidates = [condition.conditions, condition.all, condition.any].find(
    Array.isArray,
  );
  const first = Array.isArray(candidates) ? candidates[0] : null;
  return first && typeof first === "object" && !Array.isArray(first)
    ? (first as Record<string, unknown>)
    : condition;
}
function metricConditionForm(
  type: MetricRuleType,
  condition: MetricCondition,
  index: number,
): MetricConditionForm {
  const defaults = defaultMetricCondition(type, `condition-${index + 1}`);
  const key = metricWindowKey(condition.window);
  const preset = WINDOW_PRESETS.some((item) => item === key);
  const form: MetricConditionForm = {
    ...defaults,
    metric: condition.metric,
    eventKey: condition.eventName
      ? eventKey(condition.eventName, condition.eventSystem === true)
      : "",
    filterDsl: condition.filter?.filterDsl ?? "",
    window: preset ? key : "custom",
    ...(condition.window.kind === "rolling"
      ? { windowHours: String(condition.window.hours) }
      : {}),
    ...(condition.compare === "value" ? {} : { compare: condition.compare }),
    changeMode: condition.mode ?? defaults.changeMode,
    operator: condition.operator,
    value: String(condition.value),
  };
  // Where it does not apply, a later switch should find the usual minimum.
  return usesMinSample(type, form)
    ? { ...form, minSample: String(condition.minSample) }
    : form;
}
function metricConditionPayload(
  type: MetricRuleType,
  form: MetricConditionForm,
): MetricCondition {
  const event = form.metric === "events" ? parseEventKey(form.eventKey) : null;
  return {
    metric: form.metric,
    ...(event ? { eventName: event.name } : {}),
    ...(event?.system ? { eventSystem: true as const } : {}),
    ...(form.filterDsl.trim()
      ? { filter: { filterDslVersion: 1 as const, filterDsl: form.filterDsl } }
      : {}),
    window: conditionWindow(form),
    ...(type === "change"
      ? { compare: conditionCompare(form), mode: form.changeMode }
      : { compare: "value" as const }),
    operator: form.operator,
    value: formNumber(form.value),
    minSample: usesMinSample(type, form) ? formNumber(form.minSample) : 0,
  };
}
/** A limit and a change are different numbers, so the number starts over. */
export function conditionsForType(
  type: RuleFormType,
  conditions: MetricConditionForm[],
): MetricConditionForm[] {
  if (!isMetricRuleType(type)) return conditions;
  return conditions.map((condition) => ({
    ...condition,
    value: defaultValue(type, condition.metric),
  }));
}
export function nextConditionId(conditions: MetricConditionForm[]): string {
  return `condition-${Date.now()}-${conditions.length + 1}`;
}
export function formatRunAt(locale: Locale, value: number | null): string {
  if (!value) return "-";
  return shortDateTime(locale, value * 1000);
}
export function isCoolingDown(
  rule: NotificationRuleData,
  nowSeconds: number,
): boolean {
  return Boolean(rule.cooldownUntil && rule.cooldownUntil > nowSeconds);
}
export function nextRunLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  locale: Locale,
  rule: NotificationRuleData,
  nowSeconds: number,
): string {
  if (!rule.enabled) return copy.nextRunStates.disabled;
  if (isCoolingDown(rule, nowSeconds)) return copy.nextRunStates.coolingDown;
  if (rule.nextRunAt && rule.nextRunAt <= nowSeconds) {
    return copy.nextRunStates.dueNow;
  }
  return formatRunAt(locale, rule.nextRunAt);
}
export function scheduleLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  rule: NotificationRuleData,
): string {
  if (rule.schedule.kind === "daily") {
    return formatI18nTemplate(copy.scheduleDaily, {
      time: String(rule.schedule.time ?? "08:00"),
    });
  }
  if (rule.schedule.kind === "weekly") {
    const dayIndex = Number(rule.schedule.dayOfWeek ?? 1);
    return formatI18nTemplate(copy.scheduleWeekly, {
      day: copy.weekDays[Math.max(0, Math.min(6, dayIndex))] ?? "",
      time: String(rule.schedule.time ?? "08:00"),
    });
  }
  if (rule.schedule.kind === "monthly") {
    return formatI18nTemplate(copy.scheduleMonthly, {
      day: String(rule.schedule.dayOfMonth ?? 1),
      time: String(rule.schedule.time ?? "08:00"),
    });
  }
  if (rule.schedule.kind === "quarterly") {
    return formatI18nTemplate(copy.scheduleQuarterly, {
      day: String(rule.schedule.dayOfMonth ?? 1),
      time: String(rule.schedule.time ?? "08:00"),
    });
  }
  if (rule.schedule.kind === "yearly") {
    return formatI18nTemplate(copy.scheduleYearly, {
      month: String(rule.schedule.month ?? 1),
      day: String(rule.schedule.dayOfMonth ?? 1),
      time: String(rule.schedule.time ?? "08:00"),
    });
  }
  if (rule.schedule.kind === "interval") {
    if (isInsightRuleData(rule)) return copy.insight.sendSoon;
    return formatI18nTemplate(copy.scheduleInterval, {
      minutes: String(rule.schedule.everyMinutes ?? 60),
    });
  }
  return copy.scheduleCustom;
}
export function conditionLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  terms: AppMessages["conditionDescription"],
  rule: NotificationRuleData,
  categories: AppMessages["insights"]["categories"],
): string {
  if (isInsightRuleData(rule)) {
    const condition = readInsightCondition(rule.condition);
    return condition
      ? insightConditionText(copy, categories, condition)
      : terms.emptyConditions;
  }
  return describeNotificationRuleCondition(
    copy,
    terms,
    rule.type,
    rule.condition,
  );
}
function insightConditionText(
  copy: AppMessages["teamManagement"]["notifications"],
  categories: AppMessages["insights"]["categories"],
  condition: InsightRuleCondition,
): string {
  const { direction, importantOnly, moments } = condition;
  return [
    condition.categories.map((category) => categories[category]).join(", "),
    ...(direction === "both" ? [] : [copy.insight.directions[direction]]),
    ...(importantOnly ? [copy.insight.importances.important] : []),
    moments.map((moment) => copy.insight.moments[moment]).join(", "),
  ].join(" · ");
}
export function ruleSiteLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  siteById: Map<string, SiteData>,
  rule: NotificationRuleData,
): string {
  return rule.siteId === null && isInsightRuleData(rule)
    ? copy.insight.allSites
    : siteLabel(siteById, rule.siteId);
}
export function ruleTypeLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  type: string,
): string {
  if (type in copy.ruleTypes) {
    return copy.ruleTypes[type as keyof typeof copy.ruleTypes];
  }
  return type;
}
export function recipientLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  recipient: Record<string, unknown>,
  memberByUserId: Map<string, MemberData>,
  channelNames: Map<string, string> = new Map(),
): string {
  const mode = String(recipient.mode ?? "");
  const channels = channelIdsFromRecipient(recipient).map(
    (id) => channelNames.get(id) ?? copy.teamChannels,
  );
  const members =
    mode === "none" ? "" : memberLabel(copy, recipient, memberByUserId);
  return [members, ...channels].filter(Boolean).join(", ");
}
function channelIdsFromRecipient(recipient: Record<string, unknown>): string[] {
  return Array.isArray(recipient.channels)
    ? recipient.channels.filter((id): id is string => typeof id === "string")
    : [];
}
function memberLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  recipient: Record<string, unknown>,
  memberByUserId: Map<string, MemberData>,
): string {
  const mode = String(recipient.mode ?? "");
  if (mode === "users") {
    const userIds = userIdsFromRecipient(recipient);
    if (userIds.length === 0) return copy.recipientModes.users;
    return userIds
      .map((userId) => memberName(memberByUserId.get(userId)) || userId)
      .filter(Boolean)
      .join(", ");
  }
  if (mode in copy.recipientModes) {
    return copy.recipientModes[mode as keyof typeof copy.recipientModes];
  }
  return copy.recipientModes.team_admins;
}
export function memberName(member: MemberData | undefined): string {
  if (!member) return "";
  return member.name || member.username || member.email || member.userId;
}
function userIdsFromRecipient(recipient: Record<string, unknown>): string[] {
  return Array.isArray(recipient.userIds)
    ? recipient.userIds.filter(
        (userId): userId is string =>
          typeof userId === "string" && userId.length > 0,
      )
    : [];
}
export function defaultRecipientUserIds(
  members: MemberData[],
  currentUserId: string,
): string[] {
  if (members.some((member) => member.userId === currentUserId)) {
    return [currentUserId];
  }
  return members[0]?.userId ? [members[0].userId] : [];
}
export function recipientTextFromForm(
  copy: AppMessages["teamManagement"]["notifications"],
  form: RuleFormState,
  memberByUserId: Map<string, MemberData>,
  channelNames: Map<string, string> = new Map(),
): string {
  const channels = form.channelIds.map(
    (id) => channelNames.get(id) ?? copy.teamChannels,
  );
  if (form.recipientKind === "channels") {
    return channels.join(", ") || copy.customRecipientsEmpty;
  }
  if (form.recipientKind === "preset") {
    return [copy.recipientModes[form.recipientPreset], ...channels].join(", ");
  }
  const names = form.recipientUserIds
    .map((userId) => memberName(memberByUserId.get(userId)) || userId)
    .filter(Boolean);
  return [...names, ...channels].join(", ") || copy.customRecipientsEmpty;
}
/**
 * Chosen people who will not hear about the chosen site, or not about all of
 * them. Owners and admins see every site.
 */
export function recipientsWithLimits(
  form: RuleFormState,
  members: readonly MemberData[],
): MemberData[] {
  if (form.recipientKind !== "custom") return [];
  return members.filter(
    ({ userId, role, siteIds }) =>
      form.recipientUserIds.includes(userId) &&
      role === "member" &&
      siteIds.length > 0 &&
      !(form.siteId && siteIds.includes(form.siteId)),
  );
}
/** Sites whose insights arrive a day late when they are sent at this time. */
export function lateInsightSites(
  form: RuleFormState,
  sites: readonly InsightFeedSite[],
  now: number,
): InsightFeedSite[] {
  if (form.scheduleKind !== "daily") return [];
  const sentAt =
    computeNextNotificationRunAt(
      { kind: "daily", time: form.time, timezone: form.timezone },
      Math.floor(now / 1000),
    ) * 1000;
  return sites.filter(
    ({ enabled, timeZone, runSlot }) =>
      enabled &&
      timeZone !== null &&
      runSlot !== null &&
      dueInsightDay(sentAt, timeZone, runSlot) <
        insightDayAt(sentAt, timeZone) - 1,
  );
}
export function siteLabel(
  siteById: Map<string, SiteData>,
  siteId: string | null,
) {
  if (!siteId) return "-";
  const site = siteById.get(siteId);
  return site ? `${site.name} (${site.domain})` : siteId;
}
export function previewSummary(
  copy: AppMessages["teamManagement"]["notifications"],
  result: NotificationRuleEvaluationData | null,
): string {
  if (!result) return "";
  if (result.status === "triggered") return result.message.summary;
  if (result.status === "checked") return result.summary;
  return conditionErrorText(copy, result.reason) ?? result.reason;
}
/** What to change so that a condition can run, or null for other codes. */
export function conditionErrorText(
  copy: AppMessages["teamManagement"]["notifications"],
  reason: string,
): string | null {
  const texts = copy.conditionErrors;
  if (Object.hasOwn(texts, reason)) return texts[reason as keyof typeof texts];
  return reason.startsWith("invalid_") ? copy.conditionInvalidHint : null;
}
/** The same for a request the server refused. */
export function refusedConditionText(
  copy: AppMessages["teamManagement"]["notifications"],
  error: unknown,
): string | null {
  const reason = /Invalid notification condition: (\w+)/u.exec(
    error instanceof Error ? error.message : "",
  )?.[1];
  return reason ? conditionErrorText(copy, reason) : null;
}
/** Why a form cannot be saved, as far as the browser can tell. */
export function formConditionError(form: RuleFormState): string | null {
  if (form.type === "insight")
    return readInsightCondition({ ...form.insight }) ? null : "invalid_insight";
  if (form.type === "milestone")
    return Number(form.milestoneStep) > 0 ? null : "invalid_value";
  if (form.type === "health")
    return Number(form.hours) > 0 ? null : "invalid_value";
  if (!isMetricRuleType(form.type)) return null;
  const read = readMetricRuleCondition(form.type, {
    ...metricRuleCondition(form.type, form),
  });
  if (!read.ok) return read.reason;
  return form.scheduleKind === "interval" &&
    Number(form.everyMinutes) < MIN_FILTERED_INTERVAL_MINUTES &&
    read.condition.conditions.some((condition) => condition.filter)
    ? "filter_interval_too_short"
    : null;
}
function cooldownPartsFromMinutes(minutes: unknown): {
  value: string;
  unit: CooldownUnit;
} {
  const totalMinutes = Math.max(0, Math.trunc(Number(minutes ?? 360)));
  if (totalMinutes > 0 && totalMinutes % 1440 === 0) {
    return { value: String(totalMinutes / 1440), unit: "days" };
  }
  if (totalMinutes > 0 && totalMinutes % 60 === 0) {
    return { value: String(totalMinutes / 60), unit: "hours" };
  }
  return { value: String(totalMinutes), unit: "minutes" };
}
function cooldownMinutesFromForm(form: RuleFormState): number {
  const value = Math.max(0, Math.trunc(Number(form.cooldownValue || 0)));
  if (form.cooldownUnit === "days") return value * 1440;
  if (form.cooldownUnit === "hours") return value * 60;
  return value;
}
export function cooldownLabel(
  copy: AppMessages["teamManagement"]["notifications"],
  form: RuleFormState,
): string {
  const value = form.cooldownValue || "0";
  const unit = copy.cooldownUnits[form.cooldownUnit];
  return `${value} ${unit}`;
}
export function inferFormFromRule(rule: NotificationRuleData): RuleFormState {
  const type = isInsightRuleData(rule)
    ? "insight"
    : isRuleFormType(rule.type)
      ? rule.type
      : "report";
  const scheduleKind = isScheduleKind(rule.schedule.kind)
    ? rule.schedule.kind
    : "interval";
  const primaryCondition = firstCondition(rule.condition);
  const saved = isMetricRuleType(rule.type)
    ? readMetricRuleCondition(rule.type, rule.condition, rule.schedule.timezone)
    : null;
  const metricRule = saved?.ok ? saved.condition : null;
  const conditions =
    metricRule?.conditions.map((condition, index) =>
      metricConditionForm(
        type === "change" ? "change" : "threshold",
        condition,
        index,
      ),
    ) ?? [];
  const reportType = isReportType(rule.condition.reportType)
    ? rule.condition.reportType
    : scheduleKind !== "interval" && isReportType(scheduleKind)
      ? scheduleKind
      : "daily";
  const cooldown = cooldownPartsFromMinutes(rule.condition.cooldownMinutes);
  const recipientMode = String(rule.recipient.mode ?? "");
  const recipientUserIds =
    recipientMode === "users" ? userIdsFromRecipient(rule.recipient) : [];
  return {
    ...EMPTY_FORM,
    id: rule.id,
    name: rule.name,
    type,
    siteId: rule.siteId ?? "",
    enabled: rule.enabled,
    recipientKind:
      recipientMode === "users"
        ? "custom"
        : recipientMode === "none"
          ? "channels"
          : "preset",
    channelIds: channelIdsFromRecipient(rule.recipient),
    recipientPreset:
      recipientMode === "creator" || recipientMode === "all_team_members"
        ? recipientMode
        : "team_admins",
    recipientUserIds,
    scheduleKind,
    reportType,
    aiSummary: rule.condition.aiSummary === true,
    time: String(rule.schedule.time ?? "08:00"),
    timezone: String(rule.schedule.timezone ?? metricRule?.timezone ?? "UTC"),
    dayOfWeek: String(rule.schedule.dayOfWeek ?? "1"),
    dayOfMonth: String(rule.schedule.dayOfMonth ?? "1"),
    month: String(rule.schedule.month ?? "1"),
    everyMinutes: String(rule.schedule.everyMinutes ?? 60),
    combinator: metricRule?.combinator ?? "all",
    conditions:
      conditions.length > 0
        ? conditions
        : [defaultMetricCondition(type === "change" ? "change" : "threshold")],
    metric:
      primaryCondition.metric === "views" ||
      primaryCondition.metric === "sessions"
        ? primaryCondition.metric
        : "visitors",
    milestoneStep: String(
      rule.condition.step ??
        rule.condition.every ??
        rule.condition.value ??
        "1000",
    ),
    cooldownValue: cooldown.value,
    cooldownUnit: cooldown.unit,
    repeat: metricRule?.repeat ?? EMPTY_FORM.repeat,
    hours: String(rule.condition.hours ?? "12"),
    insight:
      (isInsightRuleData(rule) && readInsightCondition(rule.condition)) ||
      EMPTY_FORM.insight,
  };
}
export function defaultName(
  copy: AppMessages["teamManagement"]["notifications"],
  type: RuleFormType,
  site?: SiteData,
) {
  const siteName =
    site?.name || (type === "insight" ? copy.insight.allSites : copy.siteLabel);
  return formatI18nTemplate(copy.defaultNames[type], { site: siteName });
}
export function browserDefaultTimeZone(): string {
  return browserTimeZone() || "UTC";
}
function timeZoneOffsetLabel(timeZone: string, timestampMs: number): string {
  return formatUtcOffset(timeZoneOffsetMinutes(timeZone || "UTC", timestampMs));
}
export function scheduleTextFromForm(
  copy: AppMessages["teamManagement"]["notifications"],
  form: RuleFormState,
  timestampMs: number,
): string {
  if (form.type === "insight" && form.scheduleKind === "interval")
    return copy.insight.sendSoon;
  const timeZoneLabel = ` (${timeZoneOffsetLabel(form.timezone, timestampMs)})`;
  if (form.scheduleKind === "daily") {
    return `${formatI18nTemplate(copy.scheduleDaily, { time: form.time })}${timeZoneLabel}`;
  }
  if (form.scheduleKind === "weekly") {
    const dayIndex = Math.trunc(Number(form.dayOfWeek || 1));
    return `${formatI18nTemplate(copy.scheduleWeekly, {
      day: copy.weekDays[dayIndex] ?? copy.weekDays[1] ?? "",
      time: form.time,
    })}${timeZoneLabel}`;
  }
  if (form.scheduleKind === "monthly") {
    return `${formatI18nTemplate(copy.scheduleMonthly, {
      day: form.dayOfMonth || "1",
      time: form.time,
    })}${timeZoneLabel}`;
  }
  if (form.scheduleKind === "quarterly") {
    return `${formatI18nTemplate(copy.scheduleQuarterly, {
      day: form.dayOfMonth || "1",
      time: form.time,
    })}${timeZoneLabel}`;
  }
  if (form.scheduleKind === "yearly") {
    return `${formatI18nTemplate(copy.scheduleYearly, {
      month: form.month || "1",
      day: form.dayOfMonth || "1",
      time: form.time,
    })}${timeZoneLabel}`;
  }
  return formatI18nTemplate(copy.scheduleInterval, {
    minutes: form.everyMinutes || "60",
  });
}
function metricRuleCondition(
  type: MetricRuleType,
  form: RuleFormState,
): MetricRuleCondition {
  return {
    version: NOTIFICATION_CONDITION_VERSION,
    timezone: form.timezone || "UTC",
    combinator: form.combinator,
    conditions: form.conditions.map((item) =>
      metricConditionPayload(type, item),
    ),
    repeat: form.repeat,
    cooldownMinutes: cooldownMinutesFromForm(form),
  };
}
export function buildRulePayload(
  copy: AppMessages["teamManagement"]["notifications"],
  form: RuleFormState,
  sites: SiteData[],
) {
  const site = sites.find((item) => item.id === form.siteId);
  const name = form.name.trim() || defaultName(copy, form.type, site);
  const schedule =
    form.scheduleKind === "interval"
      ? {
          kind: "interval",
          everyMinutes: Math.trunc(Number(form.everyMinutes || 60)),
        }
      : {
          kind: form.scheduleKind,
          time: form.time || "08:00",
          timezone: form.timezone,
          ...(form.scheduleKind === "weekly"
            ? { dayOfWeek: Math.trunc(Number(form.dayOfWeek || 1)) }
            : {}),
          ...(form.scheduleKind === "monthly" ||
          form.scheduleKind === "quarterly"
            ? { dayOfMonth: Math.trunc(Number(form.dayOfMonth || 1)) }
            : {}),
          ...(form.scheduleKind === "yearly"
            ? {
                month: Math.trunc(Number(form.month || 1)),
                dayOfMonth: Math.trunc(Number(form.dayOfMonth || 1)),
              }
            : {}),
        };
  const condition =
    form.type === "report"
      ? {
          reportType: form.reportType,
          ...(form.aiSummary ? { aiSummary: true } : {}),
        }
      : form.type === "milestone"
        ? {
            metric: form.metric,
            step: Number(form.milestoneStep || 0),
          }
        : form.type === "threshold" || form.type === "change"
          ? metricRuleCondition(form.type, form)
          : form.type === "insight"
            ? form.insight
            : {
                check: "no_data",
                hours: Number(form.hours || 0),
                cooldownMinutes: cooldownMinutesFromForm(form),
              };
  return {
    name,
    siteId: form.siteId || null,
    type: form.type,
    enabled: form.enabled,
    schedule,
    condition,
    recipient: recipientPayload(form),
  };
}
/** Rules without channels are saved as older versions read them. */
function recipientPayload(form: RuleFormState): {
  mode?: string;
  userIds?: string[];
  version?: number;
  members?: { mode: string; userIds?: string[] } | null;
  channels?: { channelId: string }[];
} {
  const members =
    form.recipientKind === "channels"
      ? null
      : form.recipientKind === "custom"
        ? { mode: "users", userIds: form.recipientUserIds }
        : { mode: form.recipientPreset };
  if (members && form.channelIds.length === 0) return members;
  return {
    version: 2,
    members,
    channels: form.channelIds.map((channelId) => ({ channelId })),
  };
}
export function ruleSummaryLines(
  copy: AppMessages["teamManagement"]["notifications"],
  terms: AppMessages["conditionDescription"],
  form: RuleFormState,
  categories: AppMessages["insights"]["categories"],
): string[] {
  if (form.type === "insight")
    return [insightConditionText(copy, categories, form.insight)];
  return [
    describeNotificationFormConditions(copy, terms, {
      type: form.type,
      combinator: form.combinator,
      conditions: form.conditions.map((condition) => ({
        ...describeMetricCondition(
          metricConditionPayload(
            form.type === "change" ? "change" : "threshold",
            condition,
          ),
        ),
        value: condition.value || "-",
      })),
      reportType: form.reportType,
      metric: form.metric,
      milestoneStep: form.milestoneStep || "-",
      hours: form.hours || "-",
    }),
  ];
}
export function ruleSummaryTitle(
  copy: AppMessages["teamManagement"]["notifications"],
  form: RuleFormState,
  timestampMs: number,
): string {
  if (form.type === "report") {
    return formatI18nTemplate(copy.summaryReportSchedule, {
      period: copy.reportPeriods[form.reportType],
      schedule: scheduleTextFromForm(copy, form, timestampMs),
    });
  }
  if (form.type === "threshold" || form.type === "change") {
    return formatI18nTemplate(copy.summaryWhenConditions, {
      combinator: form.combinator === "any" ? copy.matchAny : copy.matchAll,
      type: copy.ruleTypes[form.type],
    });
  }
  return formatI18nTemplate(copy.summaryWhenSingleCondition, {
    type: copy.ruleTypes[form.type],
  });
}

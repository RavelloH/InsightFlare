import { useEffect, useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { JsonTreePanel } from "@insightflare/ui/json-tree";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  RiAddLine,
  RiCheckboxCircleLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiEyeLine,
  RiMailSendLine,
  RiNotification3Line,
  RiPauseCircleLine,
  RiPlayCircleLine,
  RiSave3Line,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { ChannelDialog } from "@/components/dashboard/admin/notification-channels/channel-dialog";
import { NotificationChannelsCard } from "@/components/dashboard/admin/notification-channels/channels-card";
import {
  channelSeesSite,
  channelTakesType,
  type NotificationChannel,
} from "@/components/dashboard/admin/notification-channels/model";
import { useNotificationChannels } from "@/components/dashboard/admin/notification-channels/use-channels";
import {
  ResourceEmptyPreview,
  ResourceEmptyState,
} from "@/components/dashboard/common/resource-empty-state";
import { GoalFilterDialog } from "@/components/dashboard/site-pages/goals/goal-filter-dialog";
import { teamNotificationsQueryOptions } from "@/lib/dashboard/management-query-options";
import { onboardingPreview } from "@/lib/dashboard/onboarding-preview";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import {
  type NotificationRuleData,
  type NotificationRuleEvaluationData,
  type NotificationRuleRunData,
} from "@/lib/dashboard-api/client/edge";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";

import {
  browserDefaultTimeZone,
  buildRulePayload,
  conditionErrorText,
  conditionLabel,
  defaultRecipientUserIds,
  EMPTY_FORM,
  formatRunAt,
  formConditionError,
  formFromDescription,
  inferFormFromRule,
  isCoolingDown,
  isInsightRuleData,
  nextRunLabel,
  previewSummary,
  recipientLabel,
  refusedConditionText,
  type RuleFormState,
  type RuleFormType,
  ruleSiteLabel,
  ruleTypeLabel,
  scheduleLabel,
  type TeamNotificationsClientProps,
} from "./model";
import { RuleFormFields } from "./rule-form";
export function TeamNotificationsClient(props: TeamNotificationsClientProps) {
  const copy = props.messages.teamManagement.notifications;
  if (onboardingPreview("resources"))
    return (
      <ResourceEmptyPreview
        pageTitle={copy.title}
        pageDescription={copy.subtitle}
        title={copy.empty}
        description={copy.subtitle}
        icon={<RiNotification3Line className="size-6" />}
        actionLabel={copy.createRule}
        previewLabel={props.messages.onboarding.preview}
      />
    );
  return <TeamNotificationsClientContent {...props} />;
}
function TeamNotificationsClientContent({
  locale,
  messages,
  teamId,
  teamSlug,
  currentUserId,
  initialData = null,
  deferredData,
}: TeamNotificationsClientProps) {
  const copy = messages.teamManagement.notifications;
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [previewingId, setPreviewingId] = useState("");
  const [runningId, setRunningId] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [testDialogOpen, setTestDialogOpen] = useState(false);
  const [previewDialogOpen, setPreviewDialogOpen] = useState(false);
  const [previewRule, setPreviewRule] = useState<NotificationRuleData | null>(
    null,
  );
  const [previewResult, setPreviewResult] =
    useState<NotificationRuleEvaluationData | null>(null);
  const [form, setForm] = useState<RuleFormState>(EMPTY_FORM);
  // The condition whose filter is being edited. The filter dialog sits next to
  // the form in a portal, so opening or leaving it reaches the form as a click
  // outside; the ref already knows when that happens.
  const [filterConditionId, setFilterConditionId] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const filterOpenRef = useRef(false);
  const channels = useNotificationChannels(currentUserId, teamId);
  const channelNames = new Map(
    channels.channels.map(({ id, name }) => [id, name]),
  );
  const [channelOpen, setChannelOpen] = useState(false);
  // Like the filter editor, a dialog of its own beside the rule form.
  const channelOpenRef = useRef(false);
  const [editedChannel, setEditedChannel] = useState<NotificationChannel>();
  const showChannelDialog = (open: boolean) => {
    channelOpenRef.current = open;
    setChannelOpen(open);
  };
  const editFilter = (conditionId: string) => {
    filterOpenRef.current = true;
    setFilterConditionId(conditionId);
    setFilterOpen(true);
  };
  const closeFilter = () => {
    filterOpenRef.current = false;
    setFilterOpen(false);
  };
  const filterWindow = useMemo(
    () => resolveTimeWindow("30d", undefined, { timeZone: form.timezone }),
    [form.timezone],
  );
  const nowSeconds = Math.floor(Date.now() / 1000);
  const rulesQueryKey = [
    "dashboard",
    "team-notification-rules",
    teamId,
    currentUserId,
  ] as const;
  const rulesQuery = useQuery({
    ...teamNotificationsQueryOptions(currentUserId, teamId, deferredData),
    initialData: initialData
      ? {
          rules: initialData.rules,
          sites: initialData.sites,
          members: initialData.members,
          emailConfigured: initialData.emailConfigured,
        }
      : undefined,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const rules = useMemo(
    () => rulesQuery.data?.rules ?? [],
    [rulesQuery.data?.rules],
  );
  const sites = useMemo(
    () => rulesQuery.data?.sites ?? [],
    [rulesQuery.data?.sites],
  );
  const members = useMemo(
    () => rulesQuery.data?.members ?? [],
    [rulesQuery.data?.members],
  );
  const emailConfigured = rulesQuery.data?.emailConfigured ?? false;
  const loading = rulesQuery.isPending;

  const siteById = useMemo(
    () => new Map(sites.map((site) => [site.id, site])),
    [sites],
  );
  const memberByUserId = useMemo(
    () => new Map(members.map((member) => [member.userId, member])),
    [members],
  );
  const enabledCount = useMemo(
    () => rules.filter((rule) => rule.enabled).length,
    [rules],
  );
  const canCreateRule = !loading && !rulesQuery.isError && sites.length > 0;

  useEffect(() => {
    if (rulesQuery.isError) toast.error(copy.loadRulesFailed);
  }, [copy.loadRulesFailed, rulesQuery.errorUpdatedAt, rulesQuery.isError]);

  function openCreate(type: RuleFormType = "report") {
    if (!canCreateRule) return;
    const firstSite = sites[0];
    setForm({
      ...EMPTY_FORM,
      type,
      siteId: firstSite?.id ?? "",
      name: "",
      scheduleKind: type === "report" ? "daily" : "interval",
      timezone: browserDefaultTimeZone(),
      recipientUserIds: defaultRecipientUserIds(members, currentUserId),
    });
    setDialogOpen(true);
  }

  function openEdit(rule: NotificationRuleData) {
    setForm(inferFormFromRule(rule));
    setDialogOpen(true);
  }

  async function saveRule() {
    if (saving) return;
    if (!form.siteId && form.type !== "insight") {
      toast.error(copy.pleaseChooseSite);
      return;
    }
    if (
      (form.recipientKind === "custom" && form.recipientUserIds.length === 0) ||
      (form.recipientKind === "channels" && form.channelIds.length === 0)
    ) {
      toast.error(copy.pleaseChooseRecipients);
      return;
    }
    if (
      channels.channels.some(
        (channel) =>
          form.channelIds.includes(channel.id) &&
          !channelSeesSite(channel, form.siteId),
      )
    ) {
      toast.error(copy.channelWithoutSite);
      return;
    }
    // A new rule, type or channel may not leave nobody to be told. A rule that
    // is like that already can still be saved, to be turned off or unbound.
    const saved = rules.find(({ id }) => id === form.id);
    const chosen = channels.channels.filter(({ id }) =>
      form.channelIds.includes(id),
    );
    if (
      form.recipientKind === "channels" &&
      chosen.length > 0 &&
      !chosen.some((channel) => channelTakesType(channel, form.type)) &&
      !(
        saved?.type === form.type &&
        chosen.every(({ id }) =>
          (
            saved.recipient.channels as { channelId: string }[] | undefined
          )?.some((bound) => bound.channelId === id),
        )
      )
    ) {
      toast.error(copy.channelSkipsType);
      return;
    }
    const reason = formConditionError(form);
    if (reason) {
      toast.error(conditionErrorText(copy, reason) ?? copy.updateRuleFailed);
      return;
    }
    setSaving(true);
    try {
      const payload = buildRulePayload(copy, form, sites);
      await requestAdminService<NotificationRuleData>("notification-rules", {
        method: form.id ? "PATCH" : "POST",
        body: form.id
          ? { ruleId: form.id, teamId, ...payload }
          : { teamId, ...payload },
      });
      await queryClient.invalidateQueries({ queryKey: rulesQueryKey });
      // How many rules use each channel has changed with it.
      void channels.reload();
      setDialogOpen(false);
      toast.success(form.id ? copy.ruleUpdated : copy.ruleCreated);
    } catch (error) {
      toast.error(
        refusedConditionText(copy, error) ??
          (form.id ? copy.updateRuleFailed : copy.createRuleFailed),
      );
    } finally {
      setSaving(false);
    }
  }

  async function toggleRule(rule: NotificationRuleData) {
    try {
      await requestAdminService<NotificationRuleData>("notification-rules", {
        method: "PATCH",
        body: {
          ruleId: rule.id,
          enabled: !rule.enabled,
        },
      });
      await queryClient.invalidateQueries({ queryKey: rulesQueryKey });
    } catch {
      toast.error(copy.updateRuleFailed);
    }
  }

  async function removeRule(rule: NotificationRuleData) {
    if (
      !window.confirm(
        formatI18nTemplate(copy.deleteConfirm, { name: rule.name }),
      )
    )
      return;
    try {
      await requestAdminService<{ id: string; removed: boolean }>(
        "notification-rules",
        {
          method: "DELETE",
          params: { id: rule.id },
        },
      );
      await queryClient.invalidateQueries({ queryKey: rulesQueryKey });
      void channels.reload();
      toast.success(copy.ruleDeleted);
    } catch {
      toast.error(copy.deleteRuleFailed);
    }
  }

  async function handleSendTest() {
    if (testing) return;
    setTesting(true);
    try {
      await requestAdminService("notification-test", {
        method: "POST",
        body: { teamId, userId: currentUserId },
      });
      toast.success(copy.testNotificationSent);
      setTestDialogOpen(false);
    } catch {
      toast.error(copy.sendTestNotificationFailed);
    } finally {
      setTesting(false);
    }
  }

  async function handlePreview(rule: NotificationRuleData) {
    if (previewingId) return;
    setPreviewRule(rule);
    setPreviewResult(null);
    setPreviewDialogOpen(true);
    setPreviewingId(rule.id);
    try {
      const result = await requestAdminService<NotificationRuleEvaluationData>(
        "notification-rules/preview",
        {
          method: "POST",
          body: { ruleId: rule.id },
        },
      );
      setPreviewResult(result);
    } catch {
      toast.error(copy.previewFailed);
    } finally {
      setPreviewingId("");
    }
  }

  async function handleRunNow(rule: NotificationRuleData) {
    if (runningId) return;
    setRunningId(rule.id);
    try {
      const result = await requestAdminService<NotificationRuleRunData>(
        "notification-rules/run",
        {
          method: "POST",
          body: { ruleId: rule.id },
        },
      );
      toast.success(
        formatI18nTemplate(copy.runResultToast, {
          messages: result.messageCount,
          sent: Number(result.summary.emailSent ?? 0),
          failed: Number(result.summary.emailFailed ?? 0),
        }),
      );
      await queryClient.invalidateQueries({ queryKey: rulesQueryKey });
    } catch {
      toast.error(copy.runFailed);
    } finally {
      setRunningId("");
    }
  }

  return (
    <div className="space-y-4">
      <PageHeading
        title={copy.title}
        subtitle={copy.subtitle}
        actions={
          <>
            <Button type="button" variant="outline" asChild>
              <Link
                href={`/${locale}/app/${teamSlug}/notifications/email-preview`}
              >
                <RiMailSendLine data-icon="inline-start" />
                <span>{copy.emailPreview}</span>
              </Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setTestDialogOpen(true)}
              disabled={loading || rulesQuery.isError}
            >
              <RiMailSendLine data-icon="inline-start" />
              <span>{copy.sendTestNotification}</span>
            </Button>
            <Button
              type="button"
              onClick={() => openCreate()}
              disabled={!canCreateRule}
            >
              <RiAddLine data-icon="inline-start" />
              <span>{copy.createRule}</span>
            </Button>
          </>
        }
      />

      <div className="grid gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiNotification3Line className="size-4" />
              {copy.rulesTitle}
            </CardTitle>
            <CardDescription>
              <AutoTransition
                as="span"
                initial={false}
                duration={0.2}
                transitionKey={
                  loading
                    ? "loading"
                    : rulesQuery.isError && !rulesQuery.data
                      ? "error"
                      : "ready"
                }
                className="inline-flex min-h-4 items-center gap-1"
              >
                {loading ? (
                  <>
                    <span>{String(copy.enabledCount).split("{count}")[0]}</span>
                    <Spinner
                      className="size-4"
                      aria-label={messages.common.loading}
                    />
                    <span>{String(copy.enabledCount).split("{count}")[1]}</span>
                  </>
                ) : (
                  formatI18nTemplate(copy.enabledCount, {
                    count:
                      rulesQuery.isError && !rulesQuery.data
                        ? "—"
                        : enabledCount,
                  })
                )}
              </AutoTransition>
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AutoResizer initial={false}>
              <AutoTransition
                transitionKey={
                  loading
                    ? "loading"
                    : rulesQuery.isError && !rulesQuery.data
                      ? "error"
                      : rules.length === 0
                        ? "empty"
                        : "data"
                }
                initial={false}
                duration={0.18}
                type="fade"
                presenceMode="wait"
              >
                {loading ? (
                  <div
                    key="loading"
                    className="flex h-40 items-center justify-center text-sm text-muted-foreground"
                  >
                    <Spinner className="mr-2 size-4" />
                    {copy.loadingRules}
                  </div>
                ) : rulesQuery.isError && !rulesQuery.data ? (
                  <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                    {copy.loadRulesFailed}
                  </div>
                ) : rules.length === 0 ? (
                  <ResourceEmptyState
                    key="empty"
                    embedded
                    title={copy.empty}
                    description={copy.subtitle}
                    icon={<RiNotification3Line className="size-6" />}
                    actionLabel={copy.createRule}
                    onCreate={canCreateRule ? openCreate : undefined}
                  />
                ) : (
                  <Table key="data">
                    <TableHeader>
                      <TableRow>
                        <TableHead>{copy.columns.name}</TableHead>
                        <TableHead>{copy.columns.type}</TableHead>
                        <TableHead>{copy.columns.site}</TableHead>
                        <TableHead>{copy.columns.recipient}</TableHead>
                        <TableHead>{copy.columns.schedule}</TableHead>
                        <TableHead>{copy.lastChecked}</TableHead>
                        <TableHead>{copy.columns.nextRun}</TableHead>
                        <TableHead>{copy.columns.status}</TableHead>
                        <TableHead>{copy.actions}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rules.map((rule) => (
                        <TableRow key={rule.id}>
                          <TableCell className="font-medium">
                            {rule.name}
                          </TableCell>
                          <TableCell>
                            {ruleTypeLabel(
                              copy,
                              isInsightRuleData(rule) ? "insight" : rule.type,
                            )}
                          </TableCell>
                          <TableCell>
                            {ruleSiteLabel(copy, siteById, rule)}
                          </TableCell>
                          <TableCell>
                            {recipientLabel(
                              copy,
                              rule.recipient,
                              memberByUserId,
                              channelNames,
                            )}
                          </TableCell>
                          <TableCell>{scheduleLabel(copy, rule)}</TableCell>
                          <TableCell>
                            {formatRunAt(locale, rule.lastCheckedAt)}
                          </TableCell>
                          <TableCell>
                            {isCoolingDown(rule, nowSeconds) ? (
                              <span className="text-xs font-medium text-foreground/70">
                                {formatI18nTemplate(copy.coolingDownUntil, {
                                  time: formatRunAt(locale, rule.cooldownUntil),
                                })}
                              </span>
                            ) : (
                              <span>
                                {nextRunLabel(copy, locale, rule, nowSeconds)}
                              </span>
                            )}
                          </TableCell>
                          <TableCell>
                            {rule.conditionError ? (
                              <Badge
                                variant="destructive"
                                title={
                                  conditionErrorText(
                                    copy,
                                    rule.conditionError,
                                  ) ?? copy.conditionInvalidHint
                                }
                              >
                                {copy.conditionInvalid}
                              </Badge>
                            ) : (
                              <Badge
                                variant={rule.enabled ? "default" : "secondary"}
                              >
                                {rule.enabled
                                  ? copy.status.enabled
                                  : copy.status.disabled}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap gap-2">
                              <TableActionButton
                                label={`${copy.preview}: ${rule.name}`}
                                disabled={previewingId === rule.id}
                                onClick={() => void handlePreview(rule)}
                                transitionKey={
                                  previewingId === rule.id
                                    ? "previewing"
                                    : "preview"
                                }
                              >
                                {previewingId === rule.id ? (
                                  <Spinner className="size-3" />
                                ) : (
                                  <RiEyeLine className="size-4" />
                                )}
                              </TableActionButton>
                              <TableActionButton
                                label={`${copy.runNow}: ${rule.name}`}
                                disabled={runningId === rule.id}
                                onClick={() => void handleRunNow(rule)}
                                transitionKey={
                                  runningId === rule.id ? "running" : "run"
                                }
                              >
                                {runningId === rule.id ? (
                                  <Spinner className="size-3" />
                                ) : (
                                  <RiPlayCircleLine className="size-4" />
                                )}
                              </TableActionButton>
                              <TableActionButton
                                label={`${copy.edit}: ${rule.name}`}
                                onClick={() => openEdit(rule)}
                              >
                                <RiEditLine className="size-4" />
                              </TableActionButton>
                              <TableActionButton
                                label={`${
                                  rule.enabled ? copy.disable : copy.enable
                                }: ${rule.name}`}
                                onClick={() => void toggleRule(rule)}
                                transitionKey={
                                  rule.enabled ? "enabled" : "disabled"
                                }
                              >
                                {rule.enabled ? (
                                  <RiPauseCircleLine className="size-4" />
                                ) : (
                                  <RiPlayCircleLine className="size-4" />
                                )}
                              </TableActionButton>
                              <TableActionButton
                                label={`${copy.delete}: ${rule.name}`}
                                tone="destructive"
                                onClick={() => void removeRule(rule)}
                              >
                                <RiDeleteBinLine className="size-4" />
                              </TableActionButton>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </AutoTransition>
            </AutoResizer>
          </CardContent>
        </Card>
      </div>

      <ResponsiveDialog open={testDialogOpen} onOpenChange={setTestDialogOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-lg">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiMailSendLine}>
              {copy.deliveryTestTitle}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.deliveryTestDescription}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <div className="space-y-3 text-sm text-muted-foreground">
              <div className="flex items-center gap-2 text-foreground">
                <RiCheckboxCircleLine className="size-4 text-success-text" />
                {copy.inAppTestHint}
              </div>
              <div
                className={`flex items-center gap-2${emailConfigured ? " text-foreground" : ""}`}
              >
                <RiMailSendLine
                  className={`size-4${emailConfigured ? " text-success-text" : ""}`}
                />
                {emailConfigured
                  ? copy.emailTestConfiguredHint
                  : copy.emailTestUnconfiguredHint}
              </div>
            </div>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setTestDialogOpen(false)}
              disabled={testing}
            >
              <RiCloseLine data-icon="inline-start" />
              <span>{messages.teamSelect.cancel}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={handleSendTest}
              disabled={testing}
            >
              {testing ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RiMailSendLine data-icon="inline-start" />
              )}
              <span>{copy.sendTestNotification}</span>
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <NotificationChannelsCard
        locale={locale}
        messages={messages}
        teamId={teamId}
        sites={sites}
        channels={channels.channels}
        loading={channels.loading}
        failed={channels.failed}
        reload={channels.reload}
      />

      <ResponsiveDialog
        open={previewDialogOpen}
        onOpenChange={setPreviewDialogOpen}
      >
        <ResponsiveDialogContent desktopClassName="max-h-[min(860px,calc(100vh-2rem))] max-w-5xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiEyeLine}>
              {copy.previewDialogTitle}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.previewDialogDescription}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody className="space-y-5">
            {previewRule?.conditionError ? (
              <p className="text-sm text-destructive">
                {conditionErrorText(copy, previewRule.conditionError) ??
                  copy.conditionInvalidHint}
              </p>
            ) : null}
            {previewRule ? (
              <div className="grid gap-3 border bg-muted/20 p-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.name}
                  </p>
                  <p className="mt-1 font-medium">{previewRule.name}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.type}
                  </p>
                  <p className="mt-1">
                    {ruleTypeLabel(
                      copy,
                      isInsightRuleData(previewRule)
                        ? "insight"
                        : previewRule.type,
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.site}
                  </p>
                  <p className="mt-1">
                    {ruleSiteLabel(copy, siteById, previewRule)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.schedule}
                  </p>
                  <p className="mt-1">{scheduleLabel(copy, previewRule)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.condition}
                  </p>
                  <p className="mt-1">
                    {conditionLabel(
                      copy,
                      messages.conditionDescription,
                      previewRule,
                      messages.insights.categories,
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.columns.recipient}
                  </p>
                  <p className="mt-1">
                    {recipientLabel(
                      copy,
                      previewRule.recipient,
                      memberByUserId,
                      channelNames,
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.previewFields.createdAt}
                  </p>
                  <p className="mt-1">
                    {formatRunAt(locale, previewRule.createdAt)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.previewFields.updatedAt}
                  </p>
                  <p className="mt-1">
                    {formatRunAt(locale, previewRule.updatedAt)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    {copy.previewFields.status}
                  </p>
                  <Badge
                    className="mt-1"
                    variant={previewRule.enabled ? "default" : "secondary"}
                  >
                    {previewRule.enabled
                      ? copy.status.enabled
                      : copy.status.disabled}
                  </Badge>
                </div>
              </div>
            ) : null}

            <AutoResizer initial duration={0.2}>
              <AutoTransition
                transitionKey={
                  previewingId
                    ? "loading"
                    : previewResult
                      ? previewResult.status
                      : "empty"
                }
                duration={0.18}
                type="fade"
                initial={false}
                presenceMode="wait"
              >
                {previewingId ? (
                  <div className="flex h-56 items-center justify-center text-sm text-muted-foreground">
                    <Spinner className="mr-2 size-4" />
                    {copy.previewFields.loadingContent}
                  </div>
                ) : previewResult ? (
                  <div className="space-y-5 text-sm">
                    <div className="grid gap-3 sm:grid-cols-[12rem_minmax(0,1fr)]">
                      <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">
                          {copy.previewFields.status}
                        </p>
                        <Badge variant="outline">{previewResult.status}</Badge>
                      </div>
                      <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">
                          {copy.previewFields.summary}
                        </p>
                        <p className="break-words">
                          {previewSummary(copy, previewResult)}
                        </p>
                      </div>
                    </div>

                    {previewResult.status === "triggered" ? (
                      <div className="space-y-5">
                        <div className="space-y-1">
                          <p className="text-xs text-muted-foreground">
                            {copy.previewFields.title}
                          </p>
                          <p className="font-medium">
                            {previewResult.message.title}
                          </p>
                        </div>
                        <div className="space-y-2">
                          <p className="text-xs text-muted-foreground">
                            {copy.previewFields.htmlPreview}
                          </p>
                          {previewResult.message.bodyHtml ? (
                            <iframe
                              title={copy.previewFields.htmlPreview}
                              sandbox=""
                              srcDoc={previewResult.message.bodyHtml}
                              className="h-[520px] w-full border bg-white"
                            />
                          ) : (
                            <div className="flex h-32 items-center justify-center border bg-muted/20 text-xs text-muted-foreground">
                              {copy.previewFields.noHtmlPreview}
                            </div>
                          )}
                        </div>
                        <div className="space-y-1">
                          <p className="text-xs text-muted-foreground">
                            {copy.previewFields.bodyText}
                          </p>
                          <OverlayScrollbar
                            axis="vertical"
                            className="max-h-64 bg-muted"
                          >
                            <pre className="whitespace-pre-wrap p-3 text-xs leading-5">
                              {previewResult.message.bodyText}
                            </pre>
                          </OverlayScrollbar>
                        </div>
                      </div>
                    ) : null}

                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">
                        {copy.previewFields.data}
                      </p>
                      <JsonTreePanel
                        value={previewResult}
                        labels={{
                          expandField: messages.events.expandField,
                          collapseField: messages.events.collapseField,
                          copyJson: messages.events.copyJson,
                          copiedJson: messages.events.copiedJson,
                          copyJsonFailed: messages.events.copyJsonFailed,
                          copyValue: messages.events.copyValue,
                          copiedValue: messages.events.copiedValue,
                          copyValueFailed: messages.events.copyValueFailed,
                        }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="h-1" />
                )}
              </AutoTransition>
            </AutoResizer>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setPreviewDialogOpen(false)}
            >
              <RiCloseLine data-icon="inline-start" />
              <span>{messages.teamSelect.cancel}</span>
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ResponsiveDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (open || (!filterOpenRef.current && !channelOpenRef.current)) {
            setDialogOpen(open);
          }
        }}
      >
        <ResponsiveDialogContent
          className="flex flex-col overflow-hidden p-0"
          desktopClassName="max-h-[min(860px,calc(100vh-1rem))] max-w-6xl"
          drawerClassName="h-[80dvh] max-h-[80dvh]"
        >
          <div className="shrink-0 border-b p-4 sm:p-6">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle icon={RiNotification3Line}>
                {form.id ? copy.editRule : copy.createRule}
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {copy.dialogDescription}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>
          </div>
          <ResponsiveDialogBody className="flex-1 p-4 sm:p-6">
            <RuleFormFields
              messages={messages}
              locale={locale}
              teamId={teamId}
              form={form}
              sites={sites}
              members={members}
              currentUserId={currentUserId}
              channels={channels.channels}
              channelNames={channelNames}
              onCreateChannel={() => {
                setEditedChannel(undefined);
                showChannelDialog(true);
              }}
              onEditChannel={(channel) => {
                setEditedChannel(channel);
                showChannelDialog(true);
              }}
              onChange={(patch) =>
                setForm((current) => ({
                  ...current,
                  ...patch,
                }))
              }
              onEditFilter={editFilter}
              onDescribed={(rule) =>
                setForm((current) => formFromDescription(current, rule, sites))
              }
            />
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter className="border-t p-4 sm:p-6">
            <Button
              type="button"
              variant="outline"
              onClick={() => setDialogOpen(false)}
              disabled={saving}
            >
              <RiCloseLine data-icon="inline-start" />
              <span>{messages.teamSelect.cancel}</span>
            </Button>
            <Button
              type="button"
              onClick={() => void saveRule()}
              disabled={saving}
            >
              {saving ? <Spinner /> : <RiSave3Line />}
              <span>{form.id ? copy.saveRule : copy.createRule}</span>
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ChannelDialog
        open={channelOpen}
        onOpenChange={showChannelDialog}
        locale={locale}
        messages={messages}
        teamId={teamId}
        sites={sites}
        channel={editedChannel}
        onStale={channels.reload}
        onSaved={async (channel) => {
          await channels.reload();
          setForm((current) =>
            // An adjusted one stays chosen or not, as it was.
            !editedChannel && channelSeesSite(channel, current.siteId)
              ? {
                  ...current,
                  channelIds: [...current.channelIds, channel.id],
                }
              : current,
          );
        }}
      />

      <GoalFilterDialog
        open={filterOpen}
        filterDsl={
          form.conditions.find((item) => item.id === filterConditionId)
            ?.filterDsl ?? ""
        }
        labels={messages.goals}
        messages={messages}
        siteId={form.siteId}
        window={filterWindow}
        observationOnly={false}
        onOpenChange={(open) => {
          if (!open) closeFilter();
        }}
        onApply={(filterDsl) => {
          setForm((current) => ({
            ...current,
            conditions: current.conditions.map((item) =>
              item.id === filterConditionId ? { ...item, filterDsl } : item,
            ),
          }));
          closeFilter();
        }}
      />
    </div>
  );
}

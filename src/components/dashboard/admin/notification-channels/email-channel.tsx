import { useState } from "react";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import { Field, FieldLabel } from "@insightflare/ui/field";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import { TableCell, TableRow } from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  RiEditLine,
  RiMailLine,
  RiMailSendLine,
  RiSave3Line,
} from "@remixicon/react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useAccountPreferences } from "@/components/time-zone-provider";
import { intlLocale } from "@/lib/dashboard/format";
import { accountPreferencesQueryOptions } from "@/lib/dashboard/management-query-options";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import {
  normalizeNotificationPreferencesData,
  type NotificationPreferencesData,
} from "@/lib/dashboard-api/client/edge";
import { type Locale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { NotificationSendResult } from "@/lib/notifications/edge/outbound";

import { type ChannelDialogProps, LANGUAGE_NAMES } from "./channel-dialog";
import { channelProblem, filterForm, filterPayload } from "./model";
import { ScopeFields, type ScopeValue } from "./scope-fields";
import { filterSummary } from "./summary";

const ACCOUNT_LANGUAGE = "account";

interface EmailChannelProps {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  email: string;
  preferences: NotificationPreferencesData;
  teams: NonNullable<ChannelDialogProps["teams"]>;
  sites: ChannelDialogProps["sites"];
  sitesReady: boolean;
}

/** The channel every account has: it can be paused, but not deleted. */
export function EmailChannelRow(props: EmailChannelProps) {
  const { locale, messages, email, preferences } = props;
  const copy = messages.notificationChannels;
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const { timeZone } = useAccountPreferences();
  const time = new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
  const { teamIds, siteIds } = preferences.emailScope;
  const latest = preferences.emailLastDelivery;
  const name = copy.providers.email;

  async function test() {
    if (testing) return;
    setTesting(true);
    try {
      const result = await requestAdminService<NotificationSendResult>(
        "notification-channels/test",
        { method: "POST", body: { channelId: "email" } },
      );
      if (result.outcome === "accepted") {
        toast.success(copy.emailChannel.testSent);
      } else if (result.outcome === "unknown") toast.warning(copy.testUnknown);
      else {
        toast.error(formatI18nTemplate(copy.testFailed, { status: "-" }));
      }
    } catch (error) {
      const problem = channelProblem(error);
      toast.error(
        problem.kind === "testWait"
          ? copy.testWait
          : error instanceof Error && error.message.includes("not configured")
            ? copy.emailChannel.notConfigured
            : formatI18nTemplate(copy.testFailed, { status: "-" }),
      );
    } finally {
      setTesting(false);
    }
  }

  return (
    <TableRow>
      <TableCell>
        <div className="flex items-center gap-2 font-medium">
          {name}
          <Badge variant="outline">{copy.emailChannel.defaultTag}</Badge>
        </div>
        <div className="font-mono text-muted-foreground">{email}</div>
      </TableCell>
      <TableCell>{name}</TableCell>
      <TableCell>
        {teamIds === null
          ? copy.allTeams
          : formatI18nTemplate(copy.teamCount, { count: teamIds.length })}
        {" · "}
        {siteIds === null
          ? copy.allSites
          : formatI18nTemplate(copy.siteCount, { count: siteIds.length })}
        {filterSummary(copy, preferences.emailScope)}
      </TableCell>
      <TableCell>
        <Badge variant={preferences.email ? "secondary" : "outline"}>
          {preferences.email ? copy.enabled : copy.disabled}
        </Badge>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {latest ? (
          <span className="inline-flex items-center gap-2">
            <Badge
              variant={latest.status === "accepted" ? "secondary" : "outline"}
            >
              {copy.lastDelivery.statuses[latest.status]}
            </Badge>
            <span className="text-muted-foreground tabular-nums">
              {time.format(latest.at * 1000)}
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">
            {copy.lastDelivery.none}
          </span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex justify-end gap-2">
          <TableActionButton
            label={`${copy.test}: ${name}`}
            disabled={testing}
            transitionKey={testing ? "testing" : "test"}
            onClick={() => void test()}
          >
            {testing ? (
              <Spinner className="size-3.5" />
            ) : (
              <RiMailSendLine className="size-4" />
            )}
          </TableActionButton>
          <TableActionButton
            label={`${copy.edit}: ${name}`}
            onClick={() => setOpen(true)}
          >
            <RiEditLine className="size-4" />
          </TableActionButton>
        </div>
        <ResponsiveDialog open={open} onOpenChange={setOpen}>
          <ResponsiveDialogContent desktopClassName="max-w-2xl">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle icon={RiMailLine}>
                {copy.emailChannel.editTitle}
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {copy.emailChannel.dialogDescription}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>
            {/* Mounted with the dialog, so that each opening starts afresh. */}
            {open ? (
              <EmailChannelForm {...props} onClose={() => setOpen(false)} />
            ) : null}
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      </TableCell>
    </TableRow>
  );
}

function EmailChannelForm({
  messages,
  userId,
  preferences,
  teams,
  sites,
  sitesReady,
  onClose,
}: EmailChannelProps & { onClose: () => void }) {
  const copy = messages.notificationChannels;
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(preferences.email);
  const [language, setLanguage] = useState(
    preferences.emailLocale || ACCOUNT_LANGUAGE,
  );
  const [scope, setScope] = useState<ScopeValue>(() => ({
    allTeams: preferences.emailScope.teamIds === null,
    // A team that was left cannot be saved again.
    teamIds: (preferences.emailScope.teamIds ?? []).filter((id) =>
      teams.some((team) => team.id === id),
    ),
    siteIds: preferences.emailScope.siteIds ?? [],
    ...filterForm(preferences.emailScope),
  }));
  const [scopeChanged, setScopeChanged] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save() {
    if (saving) return;
    if (scopeChanged && !scope.allTeams && !scope.teamIds.length) {
      toast.error(copy.teamsRequired);
      return;
    }
    setSaving(true);
    try {
      const saved = await requestAdminService<NotificationPreferencesData>(
        "notifications/preferences",
        {
          method: "PATCH",
          body: {
            email: enabled,
            emailLocale: language === ACCOUNT_LANGUAGE ? "" : language,
            // Left alone unless edited, so that pausing always works.
            ...(scopeChanged
              ? {
                  emailScope: {
                    teamIds: scope.allTeams ? null : scope.teamIds,
                    siteIds: scope.siteIds.length ? scope.siteIds : null,
                    ...filterPayload(scope),
                  },
                }
              : {}),
          },
        },
      );
      queryClient.setQueryData(
        accountPreferencesQueryOptions(userId).queryKey,
        normalizeNotificationPreferencesData(saved),
      );
      toast.success(copy.saved);
      onClose();
    } catch {
      toast.error(copy.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <ResponsiveDialogBody>
        <div className="min-h-max min-w-0 space-y-3">
          <ScopeFields
            messages={messages}
            teams={teams}
            sites={sites}
            sitesReady={sitesReady}
            value={scope}
            onChange={(patch) => {
              setScope((current) => ({ ...current, ...patch }));
              setScopeChanged(true);
            }}
          />
          <Field>
            <FieldLabel>{copy.languageLabel}</FieldLabel>
            <Select value={language} onValueChange={setLanguage}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ACCOUNT_LANGUAGE}>
                  {copy.emailChannel.accountLanguage}
                </SelectItem>
                {SUPPORTED_LOCALES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {LANGUAGE_NAMES[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={enabled} onCheckedChange={setEnabled} />
            {copy.enabledLabel}
          </label>
        </div>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <Button onClick={() => void save()} disabled={saving}>
          {saving ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RiSave3Line data-icon="inline-start" />
          )}
          {copy.save}
        </Button>
      </ResponsiveDialogFooter>
    </>
  );
}

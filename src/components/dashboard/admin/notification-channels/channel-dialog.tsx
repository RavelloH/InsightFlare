import { useState } from "react";
import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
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
import { RiNotification3Line, RiSave3Line } from "@remixicon/react";
import { toast } from "sonner";

import { browserDefaultTimeZone } from "@/components/dashboard/admin/team-notifications/model";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { type Locale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { NOTIFICATION_CHANNEL_PROVIDERS } from "@/lib/notifications/channel-config";

import {
  CHANNEL_FIELDS,
  channelForm,
  type ChannelFormState,
  channelProblem,
  createChannelPayload,
  missingChannelField,
  type NotificationChannel,
  type NotificationChannelProvider,
  updateChannelPayload,
} from "./model";

const DISCLOSURES = ["alert", "summary", "full"] as const;
// Each language under its own name.
const LANGUAGE_NAMES: Record<Locale, string> = {
  en: "English",
  zh: "简体中文",
  "zh-tw": "繁體中文",
  ja: "日本語",
};

export interface ChannelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locale: Locale;
  messages: AppMessages;
  /** The team the channel belongs to; left out for a personal one. */
  teamId?: string;
  /** Given for a personal channel, to choose which teams it hears of. */
  teams?: Array<{ id: string; name: string }>;
  sites: Array<{ id: string; name: string; domain: string; teamId?: string }>;
  /** Whether every site the person can read has been loaded. */
  sitesReady?: boolean;
  /** The channel being edited; a new one when left out. */
  channel?: NotificationChannel;
  onSaved: (channel: NotificationChannel) => void | Promise<void>;
  /** Somebody else changed the channel since it was read. */
  onStale?: () => unknown;
}

export function ChannelDialog(props: ChannelDialogProps) {
  const { open, onOpenChange, messages, channel } = props;
  const copy = messages.notificationChannels;
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent desktopClassName="max-w-2xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle icon={RiNotification3Line}>
            {channel ? copy.editTitle : copy.createTitle}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {copy.dialogDescription}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        {/* Mounted with the dialog, so that each opening starts afresh. */}
        {open ? <ChannelForm {...props} /> : null}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

function ChannelForm({
  onOpenChange,
  locale,
  messages,
  teamId,
  teams,
  sites,
  sitesReady,
  channel,
  onSaved,
  onStale,
}: ChannelDialogProps) {
  const copy = messages.notificationChannels;
  const [form, setForm] = useState<ChannelFormState>(() => {
    const initial = channelForm(locale, channel);
    // A team that was left cannot be saved again.
    return teams
      ? {
          ...initial,
          teamIds: initial.teamIds.filter((id) =>
            teams.some((team) => team.id === id),
          ),
        }
      : initial;
  });
  // Chosen sites stay listed, so that none is kept out of sight.
  const offeredSites =
    teams && !form.allTeams
      ? sites.filter(
          (site) =>
            form.teamIds.includes(site.teamId ?? "") ||
            form.siteIds.includes(site.id),
        )
      : sites;
  // Lost or deleted sites are shown too, so that they can be taken out.
  const unavailableSites = sitesReady
    ? form.siteIds
        .filter((id) => !sites.some((site) => site.id === id))
        .map((id) => ({
          id,
          name: `${copy.unavailableSite} (${id.slice(0, 8)})`,
        }))
    : [];
  const [saving, setSaving] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState(false);
  const change = (patch: Partial<ChannelFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
  };

  async function save() {
    if (saving) return;
    if (!form.name.trim()) {
      toast.error(copy.nameRequired);
      return;
    }
    const missing = channel ? null : missingChannelField(form);
    if (missing) {
      toast.error(
        formatI18nTemplate(copy.invalidField, { field: copy.fields[missing] }),
      );
      return;
    }
    if (teams && form.scopeChanged && !form.allTeams && !form.teamIds.length) {
      toast.error(copy.teamsRequired);
      return;
    }
    setSaving(true);
    try {
      const saved = await requestAdminService<NotificationChannel>(
        "notification-channels",
        {
          method: channel ? "PATCH" : "POST",
          body: channel
            ? updateChannelPayload(channel, form, confirmTarget)
            : createChannelPayload(
                teams ? { owner: "personal" } : { teamId: teamId ?? "" },
                form,
                browserDefaultTimeZone(),
              ),
        },
      );
      await onSaved(saved);
      toast.success(copy.saved);
      onOpenChange(false);
    } catch (error) {
      const problem = channelProblem(error);
      if (problem.kind === "confirmTarget") {
        setConfirmTarget(true);
      } else if (problem.kind === "field") {
        const names: Record<string, string> = copy.fields;
        toast.error(
          formatI18nTemplate(copy.invalidField, {
            field: names[problem.field] ?? problem.field,
          }),
        );
      } else if (problem.kind === "changed") {
        toast.error(copy.changedElsewhere);
        await onStale?.();
        onOpenChange(false);
      } else if (problem.kind === "tooMany") {
        toast.error(copy.tooMany);
      } else {
        toast.error(copy.saveFailed);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <ResponsiveDialogBody>
        <div className="min-h-max min-w-0 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="channel-name">{copy.nameLabel}</FieldLabel>
              <Input
                id="channel-name"
                value={form.name}
                maxLength={120}
                onChange={(event) => change({ name: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel>{copy.platformLabel}</FieldLabel>
              <Select
                value={form.provider}
                disabled={Boolean(channel)}
                onValueChange={(value) =>
                  change({
                    provider: value as NotificationChannelProvider,
                    config: {},
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NOTIFICATION_CHANNEL_PROVIDERS.filter(
                    // People already get emails at their own address, and
                    // Bark is one person's own device.
                    (provider) => provider !== (teams ? "email" : "bark"),
                  ).map((provider) => (
                    <SelectItem key={provider} value={provider}>
                      {copy.providers[provider]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>

          {channel ? (
            <FieldDescription>{copy.keepHint}</FieldDescription>
          ) : null}
          {/* Room for focus rings, which the resizer would cut off. */}
          <AutoResizer duration={0.2} className="-mx-1">
            <AutoTransition
              className="space-y-3 px-1 py-0.5"
              transitionKey={form.provider}
              duration={0.18}
              initial={false}
            >
              {CHANNEL_FIELDS[form.provider].map((field) => {
                const id = `channel-${field.key}`;
                return (
                  <Field key={`${form.provider}:${field.key}`}>
                    <FieldLabel htmlFor={id}>
                      {copy.fields[field.key]}
                      {field.optional ? ` (${copy.optional})` : ""}
                    </FieldLabel>
                    <Input
                      id={id}
                      type={field.secret ? "password" : "text"}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={form.cleared[field.key]}
                      placeholder={field.placeholder}
                      value={form.config[field.key] ?? ""}
                      onChange={(event) =>
                        change({
                          config: {
                            ...form.config,
                            [field.key]: event.target.value,
                          },
                        })
                      }
                    />
                    {channel && field.optional ? (
                      <label className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Checkbox
                          checked={Boolean(form.cleared[field.key])}
                          onCheckedChange={(checked) =>
                            change({
                              cleared: {
                                ...form.cleared,
                                [field.key]: !!checked,
                              },
                            })
                          }
                        />
                        {copy.clearSaved}
                      </label>
                    ) : null}
                  </Field>
                );
              })}
            </AutoTransition>
          </AutoResizer>

          {teams ? (
            <Field>
              <FieldLabel>{copy.teamsLabel}</FieldLabel>
              <FieldDescription>{copy.teamsDescription}</FieldDescription>
              <div>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={form.allTeams}
                    onCheckedChange={(checked) =>
                      change({ allTeams: !!checked, scopeChanged: true })
                    }
                  />
                  {copy.allTeams}
                </label>
                <AutoResizer duration={0.2}>
                  <AutoTransition
                    transitionKey={form.allTeams ? "all" : "some"}
                    duration={0.18}
                    initial={false}
                  >
                    {form.allTeams ? null : (
                      <div className="space-y-2 py-1 pt-2">
                        {teams.map((team) => (
                          <label
                            key={team.id}
                            className="flex items-center gap-2 pl-6 text-sm"
                          >
                            <Checkbox
                              checked={form.teamIds.includes(team.id)}
                              onCheckedChange={(checked) =>
                                change({
                                  teamIds: checked
                                    ? [...form.teamIds, team.id]
                                    : form.teamIds.filter(
                                        (id) => id !== team.id,
                                      ),
                                  scopeChanged: true,
                                })
                              }
                            />
                            <span className="min-w-0 truncate">
                              {team.name}
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </AutoTransition>
                </AutoResizer>
              </div>
            </Field>
          ) : null}

          <Field>
            <FieldLabel>{copy.scopeLabel}</FieldLabel>
            <FieldDescription>{copy.scopeDescription}</FieldDescription>
            <SiteScopeSelector
              ariaLabel={copy.scopeLabel}
              allSitesLabel={copy.allSites}
              selectedSiteIds={form.siteIds}
              sites={[...offeredSites, ...unavailableSites]}
              onChange={(siteIds) => change({ siteIds, scopeChanged: true })}
            />
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel>{copy.disclosureLabel}</FieldLabel>
              <Select
                value={form.disclosure}
                onValueChange={(value) =>
                  change({
                    disclosure: value as ChannelFormState["disclosure"],
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DISCLOSURES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {copy.disclosures[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>
                <AutoTransition
                  as="span"
                  className="block"
                  transitionKey={form.disclosure}
                  duration={0.18}
                  initial={false}
                >
                  {copy.disclosureHints[form.disclosure]}
                </AutoTransition>
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{copy.languageLabel}</FieldLabel>
              <Select
                value={form.locale}
                onValueChange={(value) => change({ locale: value })}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SUPPORTED_LOCALES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {LANGUAGE_NAMES[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>

          <div>
            <label className="flex items-center gap-2 text-sm">
              <Switch
                checked={form.enabled}
                onCheckedChange={(enabled) => change({ enabled })}
              />
              {copy.enabledLabel}
            </label>
            <AutoResizer duration={0.2}>
              <AutoTransition
                transitionKey={confirmTarget ? "confirm" : "none"}
                duration={0.18}
                initial={false}
              >
                {confirmTarget ? (
                  <p
                    role="alert"
                    className="pt-3 text-xs leading-5 text-warning-text"
                  >
                    {formatI18nTemplate(copy.confirmTarget, {
                      count: channel?.rules.length ?? 0,
                    })}
                  </p>
                ) : null}
              </AutoTransition>
            </AutoResizer>
          </div>
        </div>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <Button onClick={() => void save()} disabled={saving}>
          {saving ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RiSave3Line data-icon="inline-start" />
          )}
          {confirmTarget ? copy.confirm : channel ? copy.save : copy.create}
        </Button>
      </ResponsiveDialogFooter>
    </>
  );
}

import { useState } from "react";
import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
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
  teamId: string;
  sites: Array<{ id: string; name: string; domain: string }>;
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
  sites,
  channel,
  onSaved,
  onStale,
}: ChannelDialogProps) {
  const copy = messages.notificationChannels;
  const [form, setForm] = useState<ChannelFormState>(() =>
    channelForm(locale, channel),
  );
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
    setSaving(true);
    try {
      const saved = await requestAdminService<NotificationChannel>(
        "notification-channels",
        {
          method: channel ? "PATCH" : "POST",
          body: channel
            ? updateChannelPayload(channel, form, confirmTarget)
            : createChannelPayload(teamId, form, browserDefaultTimeZone()),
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
                  {NOTIFICATION_CHANNEL_PROVIDERS.map((provider) => (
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

          <Field>
            <FieldLabel>{copy.scopeLabel}</FieldLabel>
            <FieldDescription>{copy.scopeDescription}</FieldDescription>
            <SiteScopeSelector
              ariaLabel={copy.scopeLabel}
              allSitesLabel={copy.allSites}
              selectedSiteIds={form.siteIds}
              sites={sites}
              onChange={(siteIds) => change({ siteIds, siteIdsChanged: true })}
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
                {copy.disclosureHints[form.disclosure]}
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

          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={form.enabled}
              onCheckedChange={(enabled) => change({ enabled })}
            />
            {copy.enabledLabel}
          </label>

          {confirmTarget ? (
            <p role="alert" className="text-xs leading-5 text-warning-text">
              {formatI18nTemplate(copy.confirmTarget, {
                count: channel?.rules.length ?? 0,
              })}
            </p>
          ) : null}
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

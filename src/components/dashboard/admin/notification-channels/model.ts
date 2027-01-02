import type { NotificationChannelProvider } from "@/lib/notifications/channel-config";
import type {
  NotificationChannel,
  NotificationChannelDisclosure,
} from "@/lib/notifications/edge/channel-store";

export type { NotificationChannel, NotificationChannelProvider };

export interface NotificationChannelList {
  enabled: boolean;
  channels: NotificationChannel[];
}

export interface ChannelField {
  key:
    | "url"
    | "signingSecret"
    | "botToken"
    | "chatId"
    | "topicId"
    | "to"
    | "server"
    | "topic"
    | "token"
    | "deviceKey"
    | "sendKey"
    | "key"
    | "tag";
  optional?: boolean;
  secret?: boolean;
  placeholder?: string;
}

/** What each platform needs, in the order it is asked for. */
export const CHANNEL_FIELDS: Record<
  NotificationChannelProvider,
  readonly ChannelField[]
> = {
  webhook: [
    { key: "url", secret: true, placeholder: "https://example.com/hook" },
    { key: "signingSecret", secret: true, optional: true },
  ],
  telegram: [
    { key: "botToken", secret: true, placeholder: "123456:ABC…" },
    { key: "chatId", placeholder: "-1001234567890" },
    { key: "topicId", optional: true },
  ],
  email: [{ key: "to", placeholder: "team@example.com" }],
  discord: [
    {
      key: "url",
      secret: true,
      placeholder: "https://discord.com/api/webhooks/…",
    },
  ],
  slack: [
    {
      key: "url",
      secret: true,
      placeholder: "https://hooks.slack.com/services/…",
    },
  ],
  ntfy: [
    { key: "server", optional: true, placeholder: "https://ntfy.sh" },
    { key: "topic", secret: true },
    { key: "token", secret: true, optional: true },
  ],
  bark: [
    { key: "server", optional: true, placeholder: "https://api.day.app" },
    { key: "deviceKey", secret: true },
  ],
  serverchan: [
    { key: "sendKey", secret: true, placeholder: "SCT… / sctp… / scx-…" },
  ],
  feishu: [
    {
      key: "url",
      secret: true,
      placeholder: "https://open.feishu.cn/open-apis/bot/v2/hook/…",
    },
    { key: "signingSecret", secret: true, optional: true },
  ],
  lark: [
    {
      key: "url",
      secret: true,
      placeholder: "https://open.larksuite.com/open-apis/bot/v2/hook/…",
    },
    { key: "signingSecret", secret: true, optional: true },
  ],
  wecom: [
    {
      key: "url",
      secret: true,
      placeholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…",
    },
  ],
  teams: [
    {
      key: "url",
      secret: true,
      placeholder: "https://….environment.api.powerplatform.com/…",
    },
  ],
  gotify: [
    { key: "server", placeholder: "https://gotify.example.com" },
    { key: "token", secret: true },
  ],
  apprise: [
    { key: "server", placeholder: "https://apprise.example.com" },
    { key: "key", secret: true },
    { key: "tag", optional: true },
  ],
};

/** A rule about one site may only use channels that see it. */
export const channelSeesSite = (
  { scope: { siteIds } }: NotificationChannel,
  siteId: string,
) => !siteId || siteIds === null || siteIds.includes(siteId);

export interface ChannelFormState {
  provider: NotificationChannelProvider;
  name: string;
  config: Partial<Record<ChannelField["key"], string>>;
  /** Saved optional values that are to be removed. */
  cleared: Partial<Record<ChannelField["key"], boolean>>;
  /** Empty means all sites. */
  siteIds: string[];
  /** Personal channels only; reaching every team has to be said. */
  allTeams: boolean;
  teamIds: string[];
  /** An edit leaves the scope alone unless it was chosen anew. */
  scopeChanged: boolean;
  locale: string;
  disclosure: NotificationChannelDisclosure;
  enabled: boolean;
}

export function channelForm(
  locale: string,
  channel?: NotificationChannel,
): ChannelFormState {
  return {
    provider:
      (channel?.provider as NotificationChannelProvider | undefined) ??
      "webhook",
    name: channel?.name ?? "",
    config: {},
    cleared: {},
    siteIds: channel?.scope.siteIds ?? [],
    allTeams: !channel?.scope.teamIds,
    teamIds: channel?.scope.teamIds ?? [],
    scopeChanged: false,
    locale: channel?.locale || locale,
    disclosure: channel?.disclosure ?? "summary",
    enabled: channel?.enabled ?? true,
  };
}

/** The first field that has to be filled in for a new channel, if any. */
export function missingChannelField(
  form: ChannelFormState,
): ChannelField["key"] | null {
  return (
    CHANNEL_FIELDS[form.provider].find(
      ({ key, optional }) => !optional && !form.config[key]?.trim(),
    )?.key ?? null
  );
}

/** What is left blank keeps its saved value; null removes it. */
function configPayload(form: ChannelFormState) {
  const config: Record<string, string | null> = {};
  for (const { key } of CHANNEL_FIELDS[form.provider]) {
    const value = form.config[key]?.trim();
    if (form.cleared[key]) config[key] = null;
    else if (value) config[key] = value;
  }
  return config;
}

/** Whose channel it is: one team's, or the signed in person's own. */
export type ChannelOwnerRef = { teamId: string } | { owner: "personal" };

const scopePayload = (form: ChannelFormState, personal: boolean) => ({
  ...(personal ? { teamIds: form.allTeams ? null : form.teamIds } : {}),
  siteIds: form.siteIds.length > 0 ? form.siteIds : null,
});

export function createChannelPayload(
  owner: ChannelOwnerRef,
  form: ChannelFormState,
  timeZone: string,
) {
  return {
    ...owner,
    provider: form.provider,
    name: form.name.trim(),
    config: configPayload(form),
    scope: scopePayload(form, "owner" in owner),
    locale: form.locale,
    timeZone,
    disclosure: form.disclosure,
    enabled: form.enabled,
  };
}

export function updateChannelPayload(
  channel: NotificationChannel,
  form: ChannelFormState,
  confirmTargetChange: boolean,
) {
  const config = configPayload(form);
  return {
    channelId: channel.id,
    configVersion: channel.configVersion,
    name: form.name.trim(),
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(form.scopeChanged
      ? { scope: scopePayload(form, "userId" in channel.owner) }
      : {}),
    locale: form.locale,
    disclosure: form.disclosure,
    enabled: form.enabled,
    ...(confirmTargetChange ? { confirmTargetChange: true } : {}),
  };
}

export type ChannelProblem =
  | { kind: "confirmTarget" }
  | { kind: "field"; field: string }
  | { kind: "changed" | "inUse" | "tooMany" | "testWait" | "unreadable" }
  | { kind: "other" };

/** Reads why the server refused; its words are not shown to people. */
export function channelProblem(error: unknown): ChannelProblem {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("Confirm the new target")) {
    return { kind: "confirmTarget" };
  }
  const field = /Invalid notification channel config\.(\w+)/u.exec(
    message,
  )?.[1];
  if (field) return { kind: "field", field };
  if (message.includes("changed, reload")) return { kind: "changed" };
  if (message.includes("is used by rules")) return { kind: "inUse" };
  if (message.includes("Too many notification channels")) {
    return { kind: "tooMany" };
  }
  if (message.includes("Wait a minute")) return { kind: "testWait" };
  if (message.includes("can no longer be read")) return { kind: "unreadable" };
  return { kind: "other" };
}

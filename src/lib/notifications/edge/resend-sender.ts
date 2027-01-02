import { decryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { readPublicOrigin } from "@/lib/edge/public-origin";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import {
  normalizeNotificationEmailConfig,
  type NotificationEmailConfig,
  SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY,
} from "@/lib/notifications/email-config";

/** Links use the public address of the instance, if it has one. */
export async function readEmailConfig(
  env: Env,
): Promise<NotificationEmailConfig> {
  const config = normalizeNotificationEmailConfig(
    await readConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY),
  );
  if (config.enabled)
    config.baseUrl = (await readPublicOrigin(env)) || config.baseUrl;
  return config;
}

export const canSendEmail = (config: NotificationEmailConfig) =>
  Boolean(
    config.enabled &&
    config.provider === "resend" &&
    config.fromEmail &&
    config.resend.configured &&
    config.resend.apiKeyEncrypted,
  );

export type ResendSender =
  | { config: NotificationEmailConfig; apiKey: string }
  | { reason: "system_email_unconfigured" | "secret_decryption_failed" };

/** What it takes to send a mail now. */
export async function readResendSender(
  env: Env,
  read: () => Promise<NotificationEmailConfig> = () => readEmailConfig(env),
): Promise<ResendSender> {
  const config = await read();
  if (!canSendEmail(config)) return { reason: "system_email_unconfigured" };
  try {
    return {
      config,
      apiKey: await decryptNotificationSecret(
        env,
        config.resend.apiKeyEncrypted,
      ),
    };
  } catch {
    return { reason: "secret_decryption_failed" };
  }
}

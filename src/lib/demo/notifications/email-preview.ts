import { type Locale } from "@/lib/i18n/config";
import { renderNotificationEmail } from "@/lib/notifications/edge/email-renderer";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import type { NotificationEmailPreviewType } from "@/lib/notifications/message-types";
import { notificationEmailPreviewMessage } from "@/lib/notifications/preview-data";

export async function handleDemoNotificationEmailPreview(input: {
  type: NotificationEmailPreviewType;
  locale: Locale;
  format: "html" | "text" | "json";
}): Promise<
  | string
  | {
      subject: string;
      html: string;
      text: string;
    }
> {
  const locale = resolveNotificationLocale(input.locale);
  const message = notificationEmailPreviewMessage(input.type, locale);
  const rendered = await renderNotificationEmail({
    message,
    locale,
    timeZone: "Asia/Shanghai",
  });
  if (input.format === "text") return rendered.text;
  if (input.format === "json") return rendered;
  return rendered.html;
}

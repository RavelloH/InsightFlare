import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Locale } from "@/lib/i18n/config";
import type { NotificationChart } from "@/lib/notifications/chart";
import type { NotificationTone } from "@/lib/notifications/chart-image";
import {
  type NotificationDetail,
  notificationDetail,
  type NotificationPicture,
} from "@/lib/notifications/detail";
import { renderNotificationPlainText } from "@/lib/notifications/email-text";
import {
  notificationLinks,
  type NotificationPlaces,
} from "@/lib/notifications/links";
import type { NotificationMessage } from "@/lib/notifications/message";

/** An email with the chart of every insight would be long and heavy. */
const MAX_INSIGHT_PICTURES = 6;

export interface RenderNotificationEmailInput {
  message: NotificationMessage;
  locale: Locale;
  timeZone?: string | null;
  /** The address of this instance; without it there are no links. */
  baseUrl?: string;
  places?: NotificationPlaces;
  /** The address of a chart, or null to leave it out. */
  imageUrl?: (
    chart: NotificationChart,
    tone: NotificationTone,
  ) => Promise<string | null> | string | null;
}

export interface RenderedNotificationEmail {
  subject: string;
  html: string;
  text: string;
}

function picturesOf({
  picture,
  insights,
}: NotificationDetail): NotificationPicture[] {
  return [
    ...(picture ? [picture] : []),
    ...insights
      .flatMap(({ items }) => items.flatMap((item) => item.picture ?? []))
      .slice(0, MAX_INSIGHT_PICTURES),
  ];
}

export async function renderNotificationEmail({
  message,
  locale,
  timeZone,
  baseUrl,
  places,
  imageUrl,
}: RenderNotificationEmailInput): Promise<RenderedNotificationEmail> {
  const detail = notificationDetail(message, { locale, timeZone });
  const { content } = detail;
  const paths =
    baseUrl && places ? notificationLinks(message, locale, places) : null;
  const links = {
    ...(paths?.open ? { open: `${baseUrl}${paths.open}` } : {}),
    ...(paths?.rules ? { rules: `${baseUrl}${paths.rules}` } : {}),
  };
  const images = new Map<NotificationPicture, string>();
  if (imageUrl)
    for (const picture of picturesOf(detail)) {
      const url = await imageUrl(picture.chart, picture.tone);
      if (url) images.set(picture, url);
    }
  const text = renderNotificationPlainText({
    content,
    message,
    locale,
    timeZone,
    links,
  });
  const { NotificationEmail } =
    await import("@/components/email/notification-email");
  const html = `<!doctype html>${renderToStaticMarkup(
    createElement(NotificationEmail, {
      locale,
      detail,
      severity: message.severity,
      images,
      links,
    }),
  )}`;
  return {
    subject: content.subject,
    html,
    text,
  };
}

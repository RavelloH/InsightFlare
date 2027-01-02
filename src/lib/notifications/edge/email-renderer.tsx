import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { NotificationEmailProps } from "@/components/email/notification-email";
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

type Links = { readonly open?: string; readonly rules?: string };

function linksTo(
  baseUrl: string | undefined,
  paths: ReturnType<typeof notificationLinks> | null,
): Links {
  return {
    ...(baseUrl && paths?.open ? { open: `${baseUrl}${paths.open}` } : {}),
    ...(baseUrl && paths?.rules ? { rules: `${baseUrl}${paths.rules}` } : {}),
  };
}

async function picturesFor(
  detail: NotificationDetail,
  imageUrl: RenderNotificationEmailInput["imageUrl"],
) {
  const images = new Map<NotificationPicture, string>();
  if (imageUrl)
    for (const picture of picturesOf(detail)) {
      try {
        const url = await imageUrl(picture.chart, picture.tone);
        if (url) images.set(picture, url);
      } catch {
        // A mail without a picture is better than one without its layout.
      }
    }
  return images;
}

async function renderHtml(
  props: Omit<NotificationEmailProps, "images"> & {
    images: ReadonlyMap<NotificationPicture, string>;
  },
): Promise<string> {
  const { NotificationEmail } =
    await import("@/components/email/notification-email");
  return `<!doctype html>${renderToStaticMarkup(
    createElement(NotificationEmail, props),
  )}`;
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
  const links = linksTo(
    baseUrl,
    places ? notificationLinks(message, locale, places) : null,
  );
  const images = await picturesFor(detail, imageUrl);
  const text = renderNotificationPlainText({
    content,
    message,
    locale,
    timeZone,
    links,
  });
  const html = await renderHtml({
    locale,
    detail,
    severity: message.severity,
    images,
    links,
  });
  return {
    subject: content.subject,
    html,
    text,
  };
}

/**
 * The mail of a channel. It is made of what the channel may be told and of
 * nothing else of the message.
 */
export async function renderChannelEmail({
  detail,
  text,
  severity,
  locale,
  baseUrl,
  paths,
  imageUrl,
}: {
  detail: NotificationDetail;
  /** The same in plain text, which every reader can show. */
  text: string;
  severity: NotificationEmailProps["severity"];
  locale: Locale;
  baseUrl?: string;
  paths?: ReturnType<typeof notificationLinks> | null;
  imageUrl?: RenderNotificationEmailInput["imageUrl"];
}): Promise<RenderedNotificationEmail> {
  const links = linksTo(baseUrl, paths ?? null);
  const images = await picturesFor(detail, imageUrl);
  return {
    subject: detail.content.subject,
    html: await renderHtml({ locale, detail, severity, images, links }),
    text: [text, links.open, links.rules].filter(Boolean).join("\n\n"),
  };
}

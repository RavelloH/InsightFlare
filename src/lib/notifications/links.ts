import { buildSitePath } from "@/lib/dashboard/paths";
import type { Locale } from "@/lib/i18n/config";

import { insightItemsOf } from "./insight-message";
import type { NotificationMessage } from "./message";

/** The parts of addresses for the teams and sites that messages are about. */
export interface NotificationPlaces {
  readonly teams: Readonly<Record<string, string>>;
  /** With the team of today, as sites can move to another one. */
  readonly sites: Readonly<
    Record<string, { readonly teamId: string; readonly slug: string }>
  >;
}

export const NO_NOTIFICATION_PLACES: NotificationPlaces = {
  teams: {},
  sites: {},
};

type Message = Pick<NotificationMessage, "teamId" | "siteId" | "type" | "data">;

/** The sites of a message, of which one about insights can have several. */
export function notificationSiteIds({ siteId, data }: Message): string[] {
  const ids = insightItemsOf(data).map((item) => item.siteId);
  return [...new Set(ids.length > 0 ? ids : siteId ? [siteId] : [])];
}

/** Paths of what a message is about, without those that are gone. */
export function notificationLinks(
  message: Message,
  locale: Locale,
  { teams, sites }: NotificationPlaces,
): { readonly open: string | null; readonly rules: string | null } {
  const team = teams[message.teamId];
  if (message.type === "test")
    return { open: `/${locale}/app/inbox`, rules: null };
  if (!team) return { open: null, rules: null };
  const base = `/${locale}/app/${team}`;
  const siteIds = notificationSiteIds(message);
  const found = siteIds.length === 1 ? sites[siteIds[0]!] : undefined;
  const site = found?.teamId === message.teamId ? found.slug : undefined;
  const isInsight = message.type === "insight";
  return {
    open: site
      ? buildSitePath(locale, team, site, isInsight ? "insights" : undefined)
      : isInsight && siteIds.length > 1
        ? `${base}/manage/insights`
        : null,
    rules: `${base}/notifications`,
  };
}

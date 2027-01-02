import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { useQueries } from "@tanstack/react-query";

import { fetchAdminSites } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { NotificationChannelsCard } from "./channels-card";
import { useNotificationChannels } from "./use-channels";

/** The person's own channels; absent while there is nothing to offer. */
export function PersonalChannelsCard({
  locale,
  messages,
  userId,
  teams: visibleTeams,
  className,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  teams: Array<{ id: string; name: string; membershipRole?: string }>;
  className?: string;
}) {
  // System admins also see teams they are not in, which cannot be chosen.
  const teams = visibleTeams.filter((team) => team.membershipRole);
  const channels = useNotificationChannels(userId);
  const shown = channels.enabled || channels.channels.length > 0;
  const siteQueries = useQueries({
    queries: teams.map((team) => ({
      queryKey: ["dashboard", "notification-channel-sites", userId, team.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchAdminSites(team.id, { signal }),
      enabled: shown,
    })),
  });
  const sites = siteQueries.flatMap((query) => query.data ?? []);

  // Left out until there is something, so the page has no empty slot; kept
  // afterwards, so that it does not vanish at once.
  const [appeared, setAppeared] = useState(false);
  const present = channels.failed || shown;
  if (present && !appeared) setAppeared(true);
  if (!present && !appeared) return null;

  return (
    <AutoResizer initial duration={0.2} className={className}>
      <AutoTransition
        transitionKey={
          channels.failed ? "failed" : shown ? "channels" : "hidden"
        }
        duration={0.2}
      >
        {channels.failed ? (
          <p className="text-sm text-muted-foreground">
            {messages.notificationChannels.loadFailed}
          </p>
        ) : shown ? (
          <NotificationChannelsCard
            locale={locale}
            messages={messages}
            teams={teams}
            sites={sites}
            sitesReady={siteQueries.every((query) => query.isSuccess)}
            channels={channels.channels}
            enabled={channels.enabled}
            reload={channels.reload}
          />
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}

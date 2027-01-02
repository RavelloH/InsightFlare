import { useQueries, useQuery } from "@tanstack/react-query";

import { accountPreferencesQueryOptions } from "@/lib/dashboard/management-query-options";
import { fetchAdminSites } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { NotificationChannelsCard } from "./channels-card";
import { EmailChannelRow } from "./email-channel";
import { useNotificationChannels } from "./use-channels";

/** The person's own channels. */
export function PersonalChannelsCard({
  locale,
  messages,
  userId,
  email,
  teams: visibleTeams,
  className,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  /** The address of the account. */
  email: string;
  teams: Array<{ id: string; name: string; membershipRole?: string }>;
  className?: string;
}) {
  // System admins also see teams they are not in, which cannot be chosen.
  const teams = visibleTeams.filter((team) => team.membershipRole);
  const channels = useNotificationChannels(userId);
  const siteQueries = useQueries({
    queries: teams.map((team) => ({
      queryKey: ["dashboard", "notification-channel-sites", userId, team.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchAdminSites(team.id, { signal }),
    })),
  });
  const sites = siteQueries.flatMap((query) => query.data ?? []);
  const sitesReady = siteQueries.every((query) => query.isSuccess);
  const preferences = useQuery({
    ...accountPreferencesQueryOptions(userId),
    enabled: typeof window !== "undefined",
  });

  return (
    <NotificationChannelsCard
      className={className}
      locale={locale}
      messages={messages}
      teams={teams}
      sites={sites}
      sitesReady={sitesReady}
      pinned={
        preferences.data ? (
          <EmailChannelRow
            locale={locale}
            messages={messages}
            userId={userId}
            email={email}
            preferences={preferences.data}
            teams={teams}
            sites={sites}
            sitesReady={sitesReady}
          />
        ) : null
      }
      channels={channels.channels}
      loading={channels.loading || preferences.isPending}
      // Without the preferences the email channel would just be missing.
      failed={channels.failed || (preferences.isError && !preferences.data)}
      reload={() => Promise.all([channels.reload(), preferences.refetch()])}
    />
  );
}

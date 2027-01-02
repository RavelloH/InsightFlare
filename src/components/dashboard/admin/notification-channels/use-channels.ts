import { useQuery, useQueryClient } from "@tanstack/react-query";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";

import type { NotificationChannelList } from "./model";

/** The channels of a team; off until the server says they are switched on. */
export function useTeamChannels(userId: string, teamId: string) {
  const queryClient = useQueryClient();
  const queryKey = ["dashboard", "notification-channels", userId, teamId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      requestAdminService<NotificationChannelList>("notification-channels", {
        params: { teamId },
        signal,
      }),
    enabled: typeof window !== "undefined",
  });
  return {
    enabled: query.data?.enabled ?? false,
    channels: query.data?.channels ?? [],
    failed: query.isError,
    reload: () => queryClient.invalidateQueries({ queryKey }),
  };
}

import { useQuery, useQueryClient } from "@tanstack/react-query";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";

import type { NotificationChannelList } from "./model";

/** The channels of a team, or the person's own without one. */
export function useNotificationChannels(userId: string, teamId?: string) {
  const queryClient = useQueryClient();
  const queryKey = ["dashboard", "notification-channels", userId, teamId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      requestAdminService<NotificationChannelList>("notification-channels", {
        params: teamId ? { teamId } : { owner: "personal" },
        signal,
      }),
    enabled: typeof window !== "undefined",
  });
  return {
    channels: query.data?.channels ?? [],
    loading: query.isPending,
    failed: query.isError && !query.data,
    reload: () => queryClient.invalidateQueries({ queryKey }),
  };
}

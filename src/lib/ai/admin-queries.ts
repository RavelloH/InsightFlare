import { queryOptions } from "@tanstack/react-query";

import type { ChatProviderResult } from "@/lib/ai/chat-provider";
import type { PublicAiConfig } from "@/lib/ai/config";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";

export const aiConfigQueryOptions = (userId: string) =>
  queryOptions({
    queryKey: ["dashboard", "ai-config", userId],
    queryFn: ({ signal }) =>
      requestAdminService<PublicAiConfig>("ai-config", { signal }),
    enabled: typeof window !== "undefined",
  });

export const chatProviderQueryOptions = (userId: string) =>
  queryOptions({
    queryKey: ["dashboard", "ai-chat-provider", userId],
    queryFn: ({ signal }) =>
      requestAdminService<ChatProviderResult>("ai-chat-provider", { signal }),
    enabled: typeof window !== "undefined",
  });

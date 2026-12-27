import { useQuery } from "@tanstack/react-query";

import type { DescribeRuleStatus } from "@/lib/ai/rule-description";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";

export const AI_RULE_PATH = "/api/private/ai/describe-rule";
export const isDemo = import.meta.env.VITE_DEMO_MODE === "1";

/** Each is undefined until it is known. */
export function useAiAvailable(teamId: string): Partial<DescribeRuleStatus> {
  const { data } = useQuery({
    queryKey: ["dashboard", "ai-rule-status", teamId],
    queryFn: async ({ signal }) =>
      (
        await fetchPrivateJson<{ data: DescribeRuleStatus }>(
          AI_RULE_PATH,
          { teamId },
          { signal },
        )
      ).data,
    enabled: !isDemo,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return isDemo ? { available: true, reportSummaries: true } : (data ?? {});
}

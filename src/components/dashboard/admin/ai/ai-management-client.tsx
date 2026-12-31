import { useState } from "react";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import { useQuery } from "@tanstack/react-query";

import { AiChatProviderSettingsClient } from "@/components/dashboard/system-settings/ai-chat-provider-settings-client";
import { AiSettingsClient } from "@/components/dashboard/system-settings/ai-settings-client";
import {
  aiConfigQueryOptions,
  chatProviderQueryOptions,
} from "@/lib/ai/admin-queries";
import type { AiUnit } from "@/lib/ai/config";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { AiUsagePanel } from "./ai-usage-panel";

const RANGES = ["1", "7", "30", "90"] as const;

/** What AI costs, and the two services it can use. */
export function AiManagementClient({
  locale,
  messages,
  userId,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.aiUsage;
  const config = useQuery(aiConfigQueryOptions(userId)).data;
  const provider = useQuery(chatProviderQueryOptions(userId));
  const [chosen, setChosen] = useState<AiUnit | null>(null);
  const [days, setDays] = useState<(typeof RANGES)[number]>("30");
  // Each service counts in its own unit, so they cannot be added up.
  const unit =
    chosen ??
    (provider.isPending
      ? null
      : provider.data?.state.provider
        ? "tokens"
        : "neurons");
  const ranges = {
    "1": messages.ranges.today,
    "7": messages.ranges.last7d,
    "30": messages.ranges.last30d,
    "90": messages.ranges.last90d,
  };
  return (
    <div className="space-y-4">
      <PageHeading
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <>
            <Tabs
              value={unit ?? ""}
              onValueChange={(value) => setChosen(value as AiUnit)}
            >
              <TabsList aria-label={t.service}>
                <TabsTrigger value="tokens" className="px-3">
                  {messages.systemSettings.aiChat.title}
                </TabsTrigger>
                <TabsTrigger value="neurons" className="px-3">
                  Workers AI
                </TabsTrigger>
              </TabsList>
            </Tabs>
            <Select
              value={days}
              onValueChange={(value) => setDays(value as typeof days)}
            >
              <SelectTrigger aria-label={t.range} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RANGES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {ranges[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        }
      />
      {unit ? (
        <AiUsagePanel
          unit={unit}
          days={Number(days)}
          limit={
            (unit === "tokens"
              ? provider.data?.state.provider?.dailyLimit
              : config?.dailyLimit) ?? null
          }
          models={config?.models ?? []}
          locale={locale}
          messages={messages}
          userId={userId}
        />
      ) : null}
      <AiChatProviderSettingsClient messages={messages} userId={userId} />
      <AiSettingsClient messages={messages} userId={userId} />
    </div>
  );
}

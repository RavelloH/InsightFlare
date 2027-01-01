import { useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { useQuery } from "@tanstack/react-query";

import { AiChatProviderSettingsClient } from "@/components/dashboard/system-settings/ai-chat-provider-settings-client";
import { AiSettingsClient } from "@/components/dashboard/system-settings/ai-settings-client";
import {
  aiConfigQueryOptions,
  chatProviderQueryOptions,
} from "@/lib/ai/admin-queries";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { AiUsagePanel } from "./ai-usage-panel";

const RANGES = ["1", "7", "30", "90"] as const;

/** Usage and settings of the service that the tab in the header names. Each
 * counts in its own unit, so they cannot be added up. */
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
  const workersAi = useLiveSearchParams().get("service") === "workers-ai";
  const config = useQuery(aiConfigQueryOptions(userId)).data;
  const provider = useQuery(chatProviderQueryOptions(userId)).data?.state;
  const [days, setDays] = useState<(typeof RANGES)[number]>("30");
  const ranges = {
    "1": messages.ranges.today,
    "7": messages.ranges.last7d,
    "30": messages.ranges.last30d,
    "90": messages.ranges.last90d,
  };
  const usage = (
    <AiUsagePanel
      key="usage"
      unit={workersAi ? "neurons" : "tokens"}
      days={Number(days)}
      limit={
        (workersAi ? config?.dailyLimit : provider?.provider?.dailyLimit) ??
        null
      }
      models={config?.models ?? []}
      locale={locale}
      messages={messages}
      userId={userId}
    />
  );
  const settings = workersAi ? (
    <AiSettingsClient
      key="settings"
      messages={messages}
      userId={userId}
      assisting={provider?.provider?.assist}
    />
  ) : (
    <AiChatProviderSettingsClient
      key="settings"
      messages={messages}
      userId={userId}
    />
  );
  // Connecting a service comes first where there is none yet.
  const unconnected = !workersAi && provider?.provider === null;
  const service = workersAi ? "workers-ai" : "conversations";
  return (
    <div className="space-y-6">
      <PageHeading
        title={t.title}
        subtitle={t.subtitle}
        actions={
          <Select
            value={days}
            onValueChange={(value) => setDays(value as typeof days)}
          >
            <SelectTrigger aria-label={t.range} className="w-40">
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
        }
      />
      <AutoTransition
        initial={false}
        transitionKey={service}
        duration={0.16}
        type="fade"
      >
        <div key={service} className="space-y-4">
          {unconnected ? [settings, usage] : [usage, settings]}
        </div>
      </AutoTransition>
    </div>
  );
}

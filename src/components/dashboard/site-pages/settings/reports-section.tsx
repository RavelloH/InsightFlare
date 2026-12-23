import { useMemo } from "react";
import { revenueCurrencies } from "@insightflare/sdk-core/currencies";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiExchangeDollarLine } from "@remixicon/react";

import { CurrencyPicker } from "@/components/dashboard/common/currency-picker";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type { ConfigDraft, ConfigState } from "./settings-draft";
import { SettingsSection } from "./settings-fields";

export function ReportsSection({
  state,
  onChange,
  disabled,
  locale,
  messages,
}: {
  state: ConfigState;
  onChange: (patch: Partial<ConfigDraft>) => void;
  disabled: boolean;
  locale: Locale;
  messages: AppMessages;
}) {
  const copy = messages.siteSettings;
  const value = state.draft.revenueReportCurrency;
  const groups = useMemo(
    () => [
      {
        key: "all",
        items: revenueCurrencies().map((currency) => ({
          value: currency,
          currency,
        })),
      },
    ],
    [],
  );
  return (
    <SettingsSection
      title={copy.sections.reports.title}
      description={copy.sections.reports.description}
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiExchangeDollarLine className="size-4" />
            {copy.revenueCurrency.title}
          </CardTitle>
          <CardDescription>{copy.revenueCurrency.description}</CardDescription>
        </CardHeader>
        <CardContent>
          <CurrencyPicker
            locale={locale}
            messages={messages}
            label={copy.revenueCurrency.title}
            value={value}
            display={value || copy.revenueCurrency.none}
            groups={groups}
            emptyOption={copy.revenueCurrency.none}
            disabled={disabled}
            className="w-full"
            onChange={(revenueReportCurrency) =>
              onChange({ revenueReportCurrency })
            }
          />
        </CardContent>
      </Card>
    </SettingsSection>
  );
}

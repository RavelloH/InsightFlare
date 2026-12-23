import { activePlugins } from "@insightflare/sdk-config/plugin-settings";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiForbidLine, RiListSettingsLine } from "@remixicon/react";

import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { BlockingRuleRow } from "./blocking-rule-controls";
import { OrdinaryEventProjectionSettings } from "./ordinary-event-projection-settings";
import { PathAliasSettings } from "./path-alias-settings";
import {
  type BlockingErrors,
  type ConfigDraft,
  type ConfigState,
  queryRuleConflict,
} from "./settings-draft";
import { SettingsSection } from "./settings-fields";
import { BLOCKING_RULE_FIELD_DEFINITIONS } from "./settings-model";

export function RulesSection({
  state,
  errors,
  onChange,
  disabled,
  serverOnly,
  locale,
  copy,
}: {
  state: ConfigState;
  errors: BlockingErrors;
  onChange: (patch: Partial<ConfigDraft>) => void;
  disabled: boolean;
  serverOnly: boolean;
  locale: Locale;
  copy: AppMessages["siteSettings"];
}) {
  const { draft, saved } = state;
  return (
    <SettingsSection
      title={copy.sections.rules.title}
      description={copy.sections.rules.description}
    >
      {!serverOnly && (
        <Card className="gap-4 pb-0 lg:col-span-2">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiListSettingsLine className="size-4" />
              {copy.advanced.rulesTitle}
            </CardTitle>
            <CardDescription>{copy.advanced.description}</CardDescription>
          </CardHeader>
          <div>
            <PathAliasSettings
              copy={copy.pathAliases}
              advancedCopy={copy.advanced}
              value={draft.pathAliases}
              saved={saved.pathAliases}
              policy={state.raw}
              disabled={disabled}
              onChange={(pathAliases) => onChange({ pathAliases })}
            />
            <OrdinaryEventProjectionSettings
              copy={copy.ordinaryEvents}
              advancedCopy={copy.advanced}
              value={draft.ordinaryEvents}
              saved={saved.ordinaryEvents}
              features={activePlugins(saved.plugins)}
              disabled={disabled}
              onChange={(ordinaryEvents) => onChange({ ordinaryEvents })}
            />
          </div>
        </Card>
      )}
      <Card className="gap-4 pb-0 lg:col-span-2">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiForbidLine className="size-4" />
            {copy.sections.blocking.title}
          </CardTitle>
          <CardDescription>
            {copy.sections.blocking.description}
          </CardDescription>
        </CardHeader>
        <div>
          {BLOCKING_RULE_FIELD_DEFINITIONS.map(({ field, icon }) => (
            <BlockingRuleRow
              key={field}
              field={field}
              icon={icon}
              locale={locale}
              copy={copy.blockingRulesFields[field]}
              advancedCopy={copy.advanced}
              dialogCopy={copy.blockingRulesDialogs}
              value={draft.blocking[field]}
              saved={saved.blocking[field]}
              errors={errors[field]}
              conflict={
                field === "queryParameters" && queryRuleConflict(state).rules
                  ? copy.queryRulesInert
                  : undefined
              }
              disabled={disabled}
              onChange={(value) =>
                onChange({ blocking: { ...draft.blocking, [field]: value } })
              }
            />
          ))}
        </div>
      </Card>
    </SettingsSection>
  );
}

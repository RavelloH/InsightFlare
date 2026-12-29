import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@insightflare/ui/field";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import { RiBarChartBoxLine, RiLinksLine, RiRobot2Line } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import type { TrackingStrength } from "@/lib/site-settings";
import { cn } from "@/lib/utils";

import { PageUrlHookOption } from "./page-url-hook-option";
import {
  type ConfigDraft,
  type ConfigState,
  queryRuleConflict,
} from "./settings-draft";
import { SettingsSection, SettingsSwitch } from "./settings-fields";

export function CollectionSection({
  state,
  onChange,
  disabled,
  serverOnly,
  copy,
}: {
  state: ConfigState;
  onChange: (patch: Partial<ConfigDraft>) => void;
  disabled: boolean;
  serverOnly: boolean;
  copy: AppMessages["siteSettings"];
}) {
  const { draft, saved } = state;
  const strengths: {
    value: TrackingStrength;
    label: string;
    description: string;
  }[] = [
    {
      value: "strong",
      label: copy.trackingStrengthStrong,
      description: copy.trackingStrengthStrongDescription,
    },
    {
      value: "smart",
      label: copy.trackingStrengthSmart,
      description: copy.trackingStrengthSmartDescription,
    },
    {
      value: "weak",
      label: copy.trackingStrengthWeak,
      description: copy.trackingStrengthWeakDescription,
    },
  ];
  return (
    <SettingsSection
      title={copy.sections.collection.title}
      description={copy.sections.collection.description}
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiBarChartBoxLine className="size-4" />
            {copy.trackingStrengthGroupTitle}
          </CardTitle>
          <CardDescription>{copy.trackingStrengthDescription}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <RadioGroup
            aria-label={copy.trackingStrengthLabel}
            value={draft.trackingStrength}
            onValueChange={(value) =>
              onChange({ trackingStrength: value as TrackingStrength })
            }
            disabled={disabled}
            className="gap-2"
          >
            {strengths.map((item) => {
              const id = `site-settings-tracking-strength-${item.value}`;
              return (
                <FieldLabel
                  key={item.value}
                  htmlFor={id}
                  className="cursor-pointer"
                >
                  <Field
                    orientation="horizontal"
                    className={cn(
                      draft.trackingStrength === item.value
                        ? "border-foreground/30 bg-muted/30"
                        : "border-border hover:bg-muted/20",
                    )}
                  >
                    <FieldContent>
                      <FieldTitle>{item.label}</FieldTitle>
                      <FieldDescription>{item.description}</FieldDescription>
                    </FieldContent>
                    <RadioGroupItem
                      id={id}
                      value={item.value}
                      className="mt-0.5"
                    />
                  </Field>
                </FieldLabel>
              );
            })}
          </RadioGroup>
          <SettingsSwitch
            id="site-settings-privacy-signals"
            label={copy.respectPrivacySignalsLabel}
            description={copy.respectPrivacySignalsDescription}
            checked={draft.respectPrivacySignals}
            disabled={disabled}
            onCheckedChange={(respectPrivacySignals) =>
              onChange({ respectPrivacySignals })
            }
          />
        </CardContent>
      </Card>

      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiLinksLine className="size-4" />
            {copy.queryHashGroupTitle}
          </CardTitle>
          <CardDescription>{copy.queryHashGroupDescription}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <SettingsSwitch
            id="site-settings-track-query"
            label={copy.trackQueryParamsLabel}
            checked={draft.trackQueryParams}
            disabled={disabled}
            error={queryRuleConflict(state).collection && copy.queryRulesInert}
            onCheckedChange={(trackQueryParams) =>
              onChange({ trackQueryParams })
            }
          />
          <SettingsSwitch
            id="site-settings-track-hash"
            label={copy.trackHashLabel}
            checked={draft.trackHash}
            disabled={disabled}
            onCheckedChange={(trackHash) => onChange({ trackHash })}
          />
          <div className="space-y-2 border bg-muted/25 p-3">
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                {copy.queryHashPreviewOriginal}
              </p>
              <code className="block break-all text-xs">
                /products?category=books#reviews
              </code>
            </div>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                {copy.queryHashPreviewResult}
              </p>
              <code className="block break-all text-xs font-medium text-primary">
                /products{draft.trackQueryParams ? "?category=books" : ""}
                {draft.trackHash ? "#reviews" : ""}
              </code>
            </div>
          </div>
          <Disclosure
            title={copy.advanced.title}
            defaultOpen={saved.pageUrlHookEnabled}
            contentClassName="space-y-5 text-foreground"
          >
            <PageUrlHookOption
              checked={draft.pageUrlHookEnabled}
              allowed={state.pageUrlHookAllowed}
              locked={disabled || serverOnly}
              onCheckedChange={(pageUrlHookEnabled) =>
                onChange({ pageUrlHookEnabled })
              }
              copy={copy}
            />
            <SettingsSwitch
              id="site-settings-before-send"
              label={copy.beforeSendLabel}
              description={copy.beforeSendDescription}
              checked={draft.beforeSendEnabled}
              disabled={disabled || serverOnly}
              onCheckedChange={(beforeSendEnabled) =>
                onChange({ beforeSendEnabled })
              }
            />
          </Disclosure>
        </CardContent>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiRobot2Line className="size-4" />
            {copy.sections.protection.title}
          </CardTitle>
          <CardDescription>
            {copy.sections.protection.description}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-x-8 gap-y-5 lg:grid-cols-2">
          <SettingsSwitch
            id="site-settings-bot-protection"
            label={copy.botProtectionEnabledLabel}
            description={copy.botProtectionEnabledHint}
            checked={draft.botProtectionEnabled}
            disabled={disabled}
            onCheckedChange={(botProtectionEnabled) =>
              onChange({ botProtectionEnabled })
            }
          />
          <SettingsSwitch
            id="site-settings-hosting-proxy-blocking"
            label={copy.hostingProxyBlockingEnabledLabel}
            description={copy.hostingProxyBlockingEnabledHint}
            checked={draft.hostingProxyBlockingEnabled}
            disabled={disabled}
            onCheckedChange={(hostingProxyBlockingEnabled) =>
              onChange({ hostingProxyBlockingEnabled })
            }
          />
        </CardContent>
      </Card>
    </SettingsSection>
  );
}

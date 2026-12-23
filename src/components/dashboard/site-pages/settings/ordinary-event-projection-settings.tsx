import { useId, useMemo, useState } from "react";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import type { CollectProperties } from "@insightflare/sdk-core/collect-batch-v1";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RiFilter3Line } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import {
  compileOrdinaryEventRules,
  ORDINARY_EVENT_RULE_LIMITS,
  type OrdinaryEventRuleConfig,
  OrdinaryEventRuleDocument,
  ordinaryEventRuleName,
} from "@/lib/ordinary-event-rules";

import { AnimatedMessage } from "./animated-message";
import { RuleDisclosure } from "./rule-disclosure";
import { SaveButtonLabel } from "./save-button-label";
import { SettingsTextarea } from "./settings-textarea";

const linesLimit = 240_000;
const sampleLimit = 4096;
const example =
  "signup_click | signup_intent | plan: tier (pro=paid, free=free)";

export function formatOrdinaryEventRules(input: unknown): string {
  if (input === undefined) return "";
  const result = OrdinaryEventRuleDocument.safeParse(input);
  // Leave unreadable historical settings visibly invalid. An owner can
  // deliberately replace or clear them; a load never silently disables them.
  if (!result.success) return JSON.stringify(input) ?? "";
  return result.data.rules
    .map(({ from, to, fields }) =>
      [
        from,
        to,
        ...fields.map(
          (field) =>
            field.from +
            ": " +
            field.to +
            " (" +
            field.values
              .map((value) => value.from + "=" + value.to)
              .join(", ") +
            ")",
        ),
      ].join(" | "),
    )
    .join("\n");
}

function parseRules(input: string, features: TrackerFeatureSettings) {
  if (input.length > linesLimit) return null;
  const lines = input.split(/\r?\n/u).filter((line) => line.trim() !== "");
  if (lines.length > ORDINARY_EVENT_RULE_LIMITS.rules) return null;
  const rules: OrdinaryEventRuleConfig["rules"] = [];
  for (const line of lines) {
    const [from, to, ...rawFields] = line.split("|").map((x) => x.trim());
    if (!from || !to || rawFields.length > ORDINARY_EVENT_RULE_LIMITS.fields)
      return null;
    const fields: OrdinaryEventRuleConfig["rules"][number]["fields"] = [];
    for (const rawField of rawFields) {
      const match = /^([^:\s]+)\s*:\s*([^\s(]+)\s*\(([^()]*)\)$/u.exec(
        rawField,
      );
      if (!match?.[1] || !match[2] || !match[3]) return null;
      const values = [];
      for (const pair of match[3].split(",")) {
        if (values.length >= ORDINARY_EVENT_RULE_LIMITS.values) return null;
        const [valueIn, valueOut, ...extra] = pair
          .split("=")
          .map((x) => x.trim());
        if (!valueIn || !valueOut || extra.length) return null;
        values.push({ from: valueIn, to: valueOut });
      }
      fields.push({ from: match[1], to: match[2], values });
    }
    rules.push({ from, to, fields });
  }
  const config = { rules };
  try {
    return { config, compiled: compileOrdinaryEventRules(config, features) };
  } catch {
    return null;
  }
}

export function OrdinaryEventProjectionSettings({
  copy,
  advancedCopy,
  locked = false,
  value,
  saved,
  features,
  disabled,
  saving,
  onChange,
  onSave,
}: {
  copy: AppMessages["siteSettings"]["ordinaryEvents"];
  advancedCopy: AppMessages["siteSettings"]["advanced"];
  locked?: boolean;
  value: string;
  saved: string;
  features: TrackerFeatureSettings;
  disabled: boolean;
  saving: boolean;
  onChange: (value: string) => void;
  onSave: (config: OrdinaryEventRuleConfig) => void;
}) {
  const id = useId();
  const [sampleName, setSampleName] = useState("signup_click");
  const [sampleProps, setSampleProps] = useState('{"plan": "pro"}');
  const draft = useMemo(() => parseRules(value, features), [value, features]);
  const baseline = useMemo(
    () => parseRules(saved, features),
    [saved, features],
  );
  const changed =
    draft && JSON.stringify(draft.config) !== JSON.stringify(baseline?.config);
  const result = useMemo((): { message?: string; value?: string } => {
    if (!draft) return { message: copy.previewUnavailable };
    if (
      !ordinaryEventRuleName.safeParse(sampleName).success ||
      sampleProps.length > sampleLimit
    )
      return { message: copy.invalidSample };
    try {
      const sample: unknown = JSON.parse(sampleProps);
      if (!sample || typeof sample !== "object" || Array.isArray(sample))
        return { message: copy.invalidSample };
      const projected = draft.compiled.project(
        sampleName,
        sample as CollectProperties,
      );
      return projected === null
        ? { message: copy.previewDropped }
        : { value: JSON.stringify(projected, null, 2) };
    } catch {
      return { message: copy.invalidSample };
    }
  }, [copy, draft, sampleName, sampleProps]);
  return (
    <RuleDisclosure
      icon={<RiFilter3Line className="size-4" />}
      title={copy.title}
      description={copy.description}
      copy={advancedCopy}
      count={baseline?.config.rules.length ?? 0}
      valid={Boolean(draft)}
      changed={Boolean(changed)}
      locked={locked}
    >
      <div className="space-y-2 text-xs text-muted-foreground">
        <p>{copy.scope}</p>
        <p>{copy.destination}</p>
      </div>
      <div className="grid gap-x-6 gap-y-4 lg:grid-cols-2">
        <div className="grid content-start gap-2">
          <Label htmlFor={id + "-rules"}>{copy.rules}</Label>
          <SettingsTextarea
            id={id + "-rules"}
            className="font-mono"
            value={value}
            maxLength={linesLimit}
            placeholder={example}
            rows={4}
            disabled={disabled}
            aria-invalid={!draft}
            aria-describedby={
              id + "-hint" + (!draft ? " " + id + "-error" : "")
            }
            onChange={(event) => onChange(event.currentTarget.value)}
          />
          <div>
            <p className="text-xs text-muted-foreground" id={id + "-hint"}>
              {copy.hint}
            </p>
            <AnimatedMessage id={id + "-error"} error>
              {!draft && copy.invalid}
            </AnimatedMessage>
          </div>
        </div>
        <div className="grid content-start gap-2">
          <Label htmlFor={id + "-sample-name"}>{copy.sampleName}</Label>
          <Input
            id={id + "-sample-name"}
            value={sampleName}
            maxLength={120}
            disabled={disabled}
            onChange={(event) => setSampleName(event.currentTarget.value)}
          />
          <Label htmlFor={id + "-sample-properties"}>
            {copy.sampleProperties}
          </Label>
          <SettingsTextarea
            id={id + "-sample-properties"}
            className="font-mono"
            value={sampleProps}
            maxLength={sampleLimit}
            rows={2}
            disabled={disabled}
            onChange={(event) => setSampleProps(event.currentTarget.value)}
          />
          <div className="border bg-muted/25 p-3 text-xs">
            <p className="text-muted-foreground">{copy.preview}</p>
            <output
              className="mt-1 block break-all whitespace-pre-wrap font-mono"
              htmlFor={
                id +
                "-sample-name " +
                id +
                "-sample-properties " +
                id +
                "-rules"
              }
            >
              <AutoResizer initial={false} duration={0.2}>
                <AutoTransition
                  initial={false}
                  transitionKey={result.message ?? "result"}
                  duration={0.14}
                >
                  {result.message ?? result.value}
                </AutoTransition>
              </AutoResizer>
            </output>
          </div>
          <p className="text-xs text-muted-foreground">{copy.previewHint}</p>
        </div>
      </div>
      <Button
        type="button"
        disabled={disabled || saving || !draft || !changed}
        onClick={() => {
          if (draft && changed && !disabled && !saving) onSave(draft.config);
        }}
      >
        <SaveButtonLabel
          saving={saving}
          save={copy.save}
          savingLabel={copy.saving}
        />
      </Button>
    </RuleDisclosure>
  );
}

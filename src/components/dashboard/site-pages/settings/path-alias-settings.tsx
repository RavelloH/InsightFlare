import { useId, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { RiLinksLine } from "@remixicon/react";

import { matchBlockingRules, parseBlockingRules } from "@/lib/blocking";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  compileIngestPathRules,
  exactAliasPath,
  IngestPathRuleConfig,
  type IngestPathRules,
  NUMERIC_PATH_SEGMENT,
  prepareIngestPath,
} from "@/lib/ingest-path-rules";

import { AnimatedMessage } from "./animated-message";
import { RuleDisclosure } from "./rule-disclosure";
import { SaveButtonLabel } from "./save-button-label";
import { SettingsTextarea } from "./settings-textarea";

export function formatPathAliases(input: unknown): string {
  const result = IngestPathRuleConfig.safeParse(input);
  return result.success
    ? [...result.data.pathAliases, ...(result.data.numericPathRules ?? [])]
        .map(({ from, to }) => from + " | " + to)
        .join("\n")
    : "";
}

function parseAliases(text: string) {
  // Bound parsing work before allocating rows. The API checks this again.
  if (text.length > 66_000) return null;
  const rows = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (rows.length > 64) return null;
  const pathAliases: IngestPathRules["pathAliases"] = [];
  const numericPathRules: NonNullable<IngestPathRules["numericPathRules"]> = [];
  for (const row of rows) {
    const [from, to, ...extra] = row.split("|").map((part) => part.trim());
    if (!from || !to || extra.length) return null;
    (from.split("/").includes(NUMERIC_PATH_SEGMENT)
      ? numericPathRules
      : pathAliases
    ).push({ from, to });
  }
  const config = {
    pathAliases,
    ...(numericPathRules.length ? { numericPathRules } : {}),
  };
  try {
    return { config, normalize: compileIngestPathRules(config) };
  } catch {
    return null;
  }
}

export function PathAliasSettings({
  copy,
  advancedCopy,
  locked = false,
  value,
  saved,
  policy,
  disabled,
  saving,
  onChange,
  onSave,
}: {
  copy: AppMessages["siteSettings"]["pathAliases"];
  advancedCopy: AppMessages["siteSettings"]["advanced"];
  locked?: boolean;
  value: string;
  saved: string;
  policy: unknown;
  disabled: boolean;
  saving: boolean;
  onChange: (value: string) => void;
  onSave: (config: IngestPathRules) => void;
}) {
  const id = useId();
  const [sample, setSample] = useState("/docs/old");
  const draft = useMemo(() => parseAliases(value), [value]);
  const baseline = useMemo(() => parseAliases(saved), [saved]);
  const blocking = useMemo(() => parseBlockingRules(policy), [policy]);
  const sampleResult = useMemo((): { message?: string; value?: string } => {
    if (!draft || !exactAliasPath.safeParse(sample).success)
      return { message: copy.invalidSample };
    if (!blocking.ok) return { message: copy.previewUnavailable };
    const result = prepareIngestPath(
      sample,
      (pathname) =>
        matchBlockingRules(blocking, { pathname }).fields.paths.decision ===
        "allow",
      draft.normalize,
    );
    return result === null
      ? { message: copy.previewBlocked }
      : { value: result };
  }, [blocking, copy, draft, sample]);
  const changed =
    draft && JSON.stringify(draft.config) !== JSON.stringify(baseline?.config);

  return (
    <RuleDisclosure
      icon={<RiLinksLine className="size-4" />}
      title={copy.title}
      description={copy.description}
      copy={advancedCopy}
      count={
        (baseline?.config.pathAliases.length ?? 0) +
        (baseline?.config.numericPathRules?.length ?? 0)
      }
      valid={Boolean(draft)}
      changed={Boolean(changed)}
      locked={locked}
    >
      <div className="grid gap-x-6 gap-y-4 lg:grid-cols-2">
        <div className="grid content-start gap-2">
          <Label htmlFor={id + "-lines"}>{copy.rules}</Label>
          <SettingsTextarea
            id={id + "-lines"}
            className="font-mono"
            rows={4}
            value={value}
            maxLength={66000}
            placeholder="/docs/old | /docs"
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
          <Label htmlFor={id + "-sample"}>{copy.sample}</Label>
          <Input
            id={id + "-sample"}
            value={sample}
            maxLength={512}
            disabled={disabled}
            onChange={(event) => setSample(event.currentTarget.value)}
          />
          <div className="border bg-muted/25 p-3 text-xs">
            <p className="text-muted-foreground">{copy.preview}</p>
            <output
              className="mt-1 block break-all font-mono"
              htmlFor={id + "-sample " + id + "-lines"}
            >
              <AutoResizer initial={false} duration={0.2}>
                <AutoTransition
                  initial={false}
                  transitionKey={sampleResult.message ?? "result"}
                  duration={0.14}
                >
                  {sampleResult.message ?? sampleResult.value}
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
          if (draft) onSave(draft.config);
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

import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Field, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import { Spinner } from "@insightflare/ui/spinner";
import { RiSparkling2Line } from "@remixicon/react";
import { useMutation, useQuery } from "@tanstack/react-query";

import type { AiFailure } from "@/lib/ai/chart-explanation";
import { demoDescribedRule } from "@/lib/ai/demo-rule";
import {
  type DescribedRule,
  type DescribeRuleResult,
  type DescribeRuleStatus,
  MAX_RULE_SENTENCE,
} from "@/lib/ai/rule-description";
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { hasBlankNumbers } from "./model";

const PATH = "/api/private/ai/describe-rule";
const isDemo = import.meta.env.VITE_DEMO_MODE === "1";
const DEMO_DELAY_MS = 900;

class DescribeError extends Error {
  constructor(readonly reason: AiFailure) {
    super(reason);
  }
}

async function requestRule(
  teamId: string,
  locale: Locale,
  sentence: string,
): Promise<DescribedRule> {
  if (isDemo) {
    await new Promise((resolve) => setTimeout(resolve, DEMO_DELAY_MS));
    return demoDescribedRule();
  }
  const { data } = await fetchPrivateJsonMutate<{ data: DescribeRuleResult }>(
    PATH,
    "POST",
    { teamId },
    { sentence, locale },
  );
  if (data.status === "error") throw new DescribeError(data.reason);
  return data.rule;
}

/** What to look at before the rule is saved. */
function ruleNotes(
  rule: DescribedRule,
  sites: readonly SiteData[],
  t: AppMessages["aiRules"],
): string[] {
  const { settings, unsupported, missing, unseen } = rule;
  const listed = (names: readonly string[]) =>
    names.map((name) => `“${name}”`).join(" ");
  if (!settings)
    return unsupported
      ? [t.unsupported[unsupported]]
      : [
          t.notARule,
          ...(missing.length > 0
            ? [formatI18nTemplate(t.notCovered, { list: listed(missing) })]
            : []),
        ];
  // The form may not have the site, for example when it was just created.
  const isSiteOpen = rule.siteId
    ? !sites.some((site) => site.id === rule.siteId)
    : sites.length > 1 && settings.type !== "insight";
  return [
    t.filled,
    ...(hasBlankNumbers(settings) ? [t.numberMissing] : []),
    ...(isSiteOpen ? [t.siteNotNamed] : []),
    ...rule.cautions.map((caution) => t.cautions[caution]),
    ...(missing.length > 0
      ? [formatI18nTemplate(t.notCovered, { list: listed(missing) })]
      : []),
    ...(unseen.length > 0
      ? [formatI18nTemplate(t.unseen, { names: listed(unseen) })]
      : []),
  ];
}

/** Fills in the form of a new rule from one sentence. Nothing is saved. */
export function RuleDescriber({
  teamId,
  locale,
  messages,
  sites,
  onDescribed,
}: {
  teamId: string;
  locale: Locale;
  messages: AppMessages;
  sites: readonly SiteData[];
  onDescribed: (rule: DescribedRule) => void;
}) {
  const t = messages.aiRules;
  const [sentence, setSentence] = useState(isDemo ? t.example : "");
  const status = useQuery({
    queryKey: ["dashboard", "ai-rule-status", teamId],
    queryFn: async ({ signal }) =>
      (
        await fetchPrivateJson<{ data: DescribeRuleStatus }>(
          PATH,
          { teamId },
          { signal },
        )
      ).data,
    enabled: !isDemo,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const describe = useMutation({
    mutationFn: (text: string) => requestRule(teamId, locale, text),
  });
  if (!isDemo && status.data?.available !== true) return null;

  const text = sentence.trim();
  const submit = () => {
    if (!text || describe.isPending) return;
    // Not called any more once the dialog has been closed.
    describe.mutate(text, { onSuccess: onDescribed });
  };
  const failure = describe.error
    ? describe.error instanceof DescribeError
      ? describe.error.reason
      : "failed"
    : null;
  const notes = failure
    ? [t.errors[failure]]
    : describe.data
      ? [
          ...ruleNotes(describe.data, sites, t),
          ...(isDemo ? [t.demoNotice] : []),
        ]
      : [t.hint];
  return (
    <Field>
      <FieldLabel htmlFor="rule-sentence">{t.label}</FieldLabel>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id="rule-sentence"
          className="min-w-0 flex-1"
          value={sentence}
          placeholder={t.example}
          maxLength={MAX_RULE_SENTENCE}
          onChange={(event) => setSentence(event.target.value)}
          onKeyDown={(event) => {
            // Enter also ends the input of Chinese and Japanese characters.
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }}
        />
        <Button
          type="button"
          variant="outline"
          disabled={!text || describe.isPending}
          onClick={submit}
        >
          {describe.isPending ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RiSparkling2Line data-icon="inline-start" />
          )}
          <span>{describe.isPending ? t.pending : t.action}</span>
        </Button>
      </div>
      <AutoResizer initial={false}>
        <AutoTransition
          initial={false}
          transitionKey={notes.join("\n")}
          duration={0.2}
        >
          <ul
            role={failure ? "alert" : "status"}
            className="space-y-1 text-xs leading-5 text-muted-foreground"
          >
            {notes.map((note) => (
              <li key={note} className="break-words">
                {note}
              </li>
            ))}
          </ul>
        </AutoTransition>
      </AutoResizer>
    </Field>
  );
}

import { z } from "zod";

import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import type {
  ConditionCombinator,
  ConditionOperator,
  RuleMetric,
} from "@/lib/notifications/metric-condition";

import type { AiFailure } from "./chart-explanation";

export const AI_RULE_FEATURE = "rule_description";
export const MAX_RULE_SENTENCE = 300;

export const RuleSentenceSchema = z.strictObject({
  locale: z.enum(SUPPORTED_LOCALES),
  sentence: z.string().trim().min(1).max(MAX_RULE_SENTENCE),
});

/** A number is null when the sentence does not give it. */
export interface DescribedCondition {
  metric: RuleMetric;
  /** `custom:<name>` or `system:<name>`; every event when empty. */
  eventKey: string;
  filterDsl: string;
  /** A name of `metricWindowKey`. */
  window: string;
  compare: "previous_period" | "same_period_last_week";
  changeMode: "percent" | "absolute";
  operator: ConditionOperator;
  /** Negative for a fall, as in saved rules. */
  value: number | null;
}

export type DescribedSettings =
  | {
      type: "threshold" | "change";
      combinator: ConditionCombinator;
      conditions: DescribedCondition[];
    }
  | { type: "health"; hours: number | null }
  | {
      type: "milestone";
      metric: "views" | "visitors" | "sessions";
      step: number | null;
    }
  | {
      type: "report";
      reportType: "daily" | "weekly" | "monthly" | "quarterly" | "yearly";
      time: string | null;
      dayOfWeek: number | null;
      dayOfMonth: number | null;
    }
  | { type: "insight"; time: string | null; importantOnly: boolean };

/** Things people ask for that no rule can look at. */
export type UnsupportedTopic = "funnel" | "revenue" | "steps";
/** Parts of a sentence that a rule leaves out. */
export type RuleCaution = "delivery" | "visitorKind" | "reportDate";

export type RuleSentence = z.infer<typeof RuleSentenceSchema>;

export interface DescribedRule {
  /** Null when the sentence cannot become a rule. */
  settings: DescribedSettings | null;
  /** Null when the sentence names no site. */
  siteId: string | null;
  unsupported: UnsupportedTopic | null;
  cautions: RuleCaution[];
  /** What the model could not cover, in its own words. */
  missing: string[];
  /** Names in the rule that recent data does not have. */
  unseen: string[];
}

export type DescribeRuleResult =
  | { status: "ok"; rule: DescribedRule }
  | { status: "error"; reason: AiFailure };

export interface DescribeRuleStatus {
  available: boolean;
  /** Whether scheduled reports can be summarized, which has its own limit. */
  reportSummaries: boolean;
}

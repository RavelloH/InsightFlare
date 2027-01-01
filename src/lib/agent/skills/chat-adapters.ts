// How the built-in assistant does a task with what it can run: cli commands,
// run_js, cards and proposals. Only tasks it can do are listed.

import { ANALYSIS_PRINCIPLES as P } from "@/lib/agent/knowledge/semantics";

export interface ChatSkillAdapter {
  tools: readonly ("cli" | "run_js" | "cards" | "propose")[];
  steps: readonly string[];
  /** Commands that run as written, without names that only the site knows. */
  commands: readonly string[];
  limitations?: readonly string[];
}

const PROPOSAL =
  "Prepare it with propose. The user checks and saves it; nothing is saved, changed or deleted by you.";

export const chatSkillAdapters: Readonly<Record<string, ChatSkillAdapter>> = {
  traffic_investigation: {
    tools: ["cli", "run_js", "cards"],
    steps: [
      P.baseline,
      `${P.totalsFirst} Read the totals and the days, then channel, source and page against the range before.`,
      "Read notes for releases, campaigns and unusual changes.",
      P.recheck,
      P.uncertainty,
    ],
    commands: [
      "traffic --compare prev",
      "traffic --by day --compare prev",
      "traffic --by channel --compare prev",
      "notes",
    ],
  },
  exploratory_analysis: {
    tools: ["cli", "run_js", "cards"],
    steps: [
      P.baseline,
      P.totalsFirst,
      "Narrow down with --by, --and and --filter; work out shares and changes with run_js.",
      P.recheck,
      P.uncertainty,
      P.stop,
    ],
    commands: [
      "traffic --compare prev",
      "traffic --by source --compare prev",
      "traffic --by page --limit 10",
    ],
    limitations: [
      "Only the breakdowns of the commands exist; there is no free query language.",
    ],
  },
  filter_construction: {
    tools: ["cli"],
    steps: [
      "Read help topic filter for the fields, and item whole for conditions about sessions and visitors.",
      "Look up real values and event names before writing them into a condition.",
      "Run the condition with --filter and check that the result is plausible against the total without it.",
    ],
    commands: [
      "traffic --by page --limit 10",
      "events",
      "traffic --filter 'VISITOR { countDistinct(PAGE -> path) gte 5 } exists'",
    ],
  },
  data_quality_diagnostics: {
    tools: ["cli", "run_js"],
    steps: [
      "Confirm site, range, time zone and filter of the numbers that seem to differ.",
      "Read the same totals by day to find where they part, and read the notes of the results: estimated or partial values.",
      P.uncertainty,
    ],
    commands: ["traffic", "traffic --by day", "notes"],
    limitations: [
      "How data is stored or collected cannot be inspected from here.",
    ],
  },
  conversion_analysis: {
    tools: ["cli", "run_js", "cards"],
    steps: [
      "List the saved goals and funnels, and settle what counts and the denominator.",
      P.baseline,
      "Read the conversion over time and by channel or device; for an order of steps use funnel.",
      P.recheck,
      P.uncertainty,
    ],
    commands: [
      "goal",
      "goal @purchase --by channel --compare prev",
      "funnel 'page.path eq \"/\"' 'event.name eq \"@purchase\"'",
    ],
  },
  event_analysis: {
    tools: ["cli", "run_js", "cards"],
    steps: [
      "Find the real event names first, and the properties of the one meant.",
      P.baseline,
      "Read the event over time and by page, source or device.",
      P.uncertainty,
    ],
    commands: ["events", "events --by day --compare prev"],
    limitations: ["Values of properties exist only where they are shared."],
  },
  performance_analysis: {
    tools: ["cli", "cards"],
    steps: [
      "Read all metrics at p75 with their samples, and compare with the period before.",
      "Break one metric down by page or device; ignore groups with few samples.",
      P.uncertainty,
    ],
    commands: [
      "speed --compare prev",
      "speed --by page --metric lcp",
      "speed --by device --metric lcp",
    ],
  },
  revenue_analysis: {
    tools: ["cli", "run_js", "cards"],
    steps: [
      P.baseline,
      "Read orders, revenue, average order and buyers, then by day and channel.",
      "Do not add amounts of different currencies.",
      P.uncertainty,
    ],
    commands: ["revenue --compare prev", "revenue --by channel --compare prev"],
  },
  attribution_analysis: {
    tools: ["cli", "cards"],
    steps: [
      "Settle which conversion counts; attribution takes a name and no condition.",
      "Read the credit by channel or campaign, and path or visits for the way to the conversion.",
      "Credit is a rule of assignment, not proof of cause.",
    ],
    commands: [
      "attribution purchase --by channel",
      "attribution purchase --by path",
    ],
  },
  path_analysis: {
    tools: ["cli", "cards"],
    steps: [
      "Read the frequent sequences, then the pages right before or after the page in question.",
      "Use funnel to count an order of steps exactly.",
    ],
    commands: ["paths", "paths --after /"],
  },
  retention_analysis: {
    tools: ["cli", "cards"],
    steps: [
      "Read retention over a range of some weeks, at most 90 days.",
      "Recent weeks have had less time to return; do not compare them with older ones as if complete.",
    ],
    commands: ["retention --range 2026-11-01..2026-12-27"],
  },
  site_annotation_management: {
    tools: ["cli", "propose"],
    steps: ["Read the notes that already exist.", PROPOSAL],
    commands: ["notes"],
    limitations: ["Existing annotations cannot be edited or deleted."],
  },
  goal_analysis_and_management: {
    tools: ["cli", "propose"],
    steps: [
      "List the saved goals, and check the condition with goal before proposing it.",
      PROPOSAL,
    ],
    commands: ["goal", "goal @purchase"],
    limitations: ["Saved goals cannot be edited or deleted."],
  },
  funnel_analysis_and_management: {
    tools: ["cli", "propose"],
    steps: [
      "Check the steps with funnel on present data before proposing them.",
      PROPOSAL,
    ],
    commands: [
      "goal",
      "funnel 'page.path eq \"/\"' 'event.name eq \"@purchase\"'",
    ],
    limitations: ["Saved funnels cannot be edited or deleted."],
  },
  dashboard_creation: {
    tools: ["cards", "propose"],
    steps: [
      "Make the cards the dashboard should have with cards and check their numbers.",
      "Use the rows, ready or goal data of cards, as cards made from a result cannot be saved.",
      PROPOSAL,
    ],
    commands: [],
    limitations: ["Saved dashboards cannot be read, edited or deleted."],
  },
};

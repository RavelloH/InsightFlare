// The help of the built-in assistant: only what its tools can do, made from the
// same constants as their descriptions. Nothing here reads data.

import {
  ANALYSIS_PRINCIPLES,
  COMPLETENESS_SEMANTICS,
  METRIC_SEMANTICS,
  SCOPE_SEMANTICS,
} from "@/lib/agent/knowledge/semantics";
import {
  type KnowledgeEntry,
  type KnowledgeTopic,
  lookupHelp,
  printHelp,
} from "@/lib/agent/knowledge/service";
import { chatSkills } from "@/lib/agent/skills/registry";

import { cardSections, chartHelp, CHAT_PRESETS } from "./card-help";
import { commandHelp, filterSyntax, WHOLE_FILTER_HELP } from "./cli-help";
import { NOT_SHARED } from "./details";
import { PROPOSAL_KINDS, PROPOSAL_RULES } from "./propose-help";
import { RANGE_HELP } from "./ranges";

const entry = (
  id: string,
  summary: string,
  text: string,
  more: Omit<KnowledgeEntry, "id" | "summary" | "text"> = {},
): KnowledgeEntry => ({ id, summary, text: () => text, ...more });

const firstSentence = (text: string) =>
  text.split("\n")[0]!.split(". ")[0]!.slice(0, 160);

const COMMAND_ALIASES: Readonly<Record<string, readonly string[]>> = {
  traffic: ["流量", "访问", "访客", "views", "sessions", "visitors"],
  events: ["事件"],
  goal: ["目标", "转化", "conversion"],
  funnel: ["漏斗"],
  revenue: ["收入", "订单", "orders"],
  attribution: ["归因"],
  retention: ["留存"],
  speed: ["性能", "速度", "web vitals", "lcp"],
  paths: ["路径"],
  notes: ["备注", "异常", "annotations"],
};

function catalogue(details: boolean): readonly KnowledgeTopic[] {
  const commands = commandHelp(details);
  return [
    {
      id: "cli",
      summary: "The commands of cli, one entry each.",
      aliases: ["commands", "命令"],
      items: Object.entries(commands).map(([name, text]) =>
        entry(name, firstSentence(text), text, {
          aliases: COMMAND_ALIASES[name],
        }),
      ),
    },
    {
      id: "filter",
      summary: "Conditions for --filter, cards and proposals.",
      aliases: ["conditions", "dsl", "过滤", "筛选", "条件"],
      items: [
        entry("syntax", "Operators and fields.", filterSyntax(details), {
          aliases: ["operators", "fields", "语法"],
        }),
        entry(
          "whole",
          "Conditions on whole sessions or visitors.",
          `${WHOLE_FILTER_HELP}
${SCOPE_SEMANTICS}`,
          { aliases: ["session", "visitor", "selectors", "会话", "访客"] },
        ),
      ],
    },
    {
      id: "metrics",
      summary: "What the numbers mean and which can be added.",
      aliases: ["指标", "口径"],
      text: () =>
        [
          "A session is one visit to the site. A visitor who comes twice has two sessions.",
          METRIC_SEMANTICS.additivity,
          METRIC_SEMANTICS.teamTotals,
          METRIC_SEMANTICS.ratios,
          METRIC_SEMANTICS.coverage,
        ].join("\n"),
    },
    {
      id: "ranges",
      summary: "Periods of --range and --compare.",
      aliases: ["time", "compare", "时间", "日期", "对比"],
      text: () =>
        `--range and "range" of cards: ${RANGE_HELP}. Days are those of the time zone of the user. Weeks begin on Monday.
--compare prev is as many days just before; a day that is not over is compared up to the same hour. prev_month and prev_year are the same dates a month or a year before. --compare also takes a range.`,
    },
    {
      id: "cards",
      summary: "Data, steps, binding, options and charts of cards.",
      aliases: ["chart", "charts", "图表", "卡片"],
      items: [
        entry(
          "data",
          "Rows, results and ready figures, with their fields.",
          cardSections.data(details),
          { aliases: ["sources", "dataset", "measures", "数据"] },
        ),
        entry("steps", "Calculations on the data.", cardSections.steps(), {
          aliases: ["transforms", "formula", "join", "计算"],
        }),
        entry("bind", "Fields to roles, and styles.", cardSections.bind(), {
          aliases: ["styles", "roles"],
        }),
        entry("options", "Options and sizes.", cardSections.options(), {
          aliases: ["size", "stack"],
        }),
        entry("charts", "Every chart with its roles.", cardSections.charts()),
        entry("examples", "Whole cards.", cardSections.examples()),
        ...CHAT_PRESETS.map((preset) =>
          entry(preset.id, `Chart ${preset.id}.`, chartHelp(preset), {
            schema: () => ({
              chart: preset.id,
              roles: preset.roles,
              options:
                chartHelp(preset)
                  .match(/\{(.*)\}/)?.[1]
                  ?.split(",") ?? [],
            }),
            related: [
              { topic: "cards", item: "data" },
              { topic: "cards", item: "bind" },
            ],
          }),
        ),
      ],
    },
    {
      id: "results",
      summary: "Results r1, r2, ... and what they can be used for.",
      aliases: ["结果"],
      text: () =>
        `Each read gets a number r1, r2, ... "show rN [--from 41]" of cli prints more rows, run_js calculates over them and a card can draw them. A result that says it does not have all rows is a part: never give its sum as the total. Results stay available in the conversation while the user may read their site.
${COMPLETENESS_SEMANTICS}`,
      related: [{ topic: "run_js" }, { topic: "cli", item: "show" }],
    },
    {
      id: "run_js",
      summary: "Calculations over results.",
      aliases: ["javascript", "forecast", "预测", "计算"],
      text: () =>
        `r1.rows is a list of objects whose keys are the columns of r1. change(now, before) gives a percentage; day('2026-12-27') gives the weekday, 0 is Sunday. End with a value or use console.log. A list of objects with plain values at the end becomes a new result, which a card can draw; write days as 2026-12-27. Each run starts empty. It cannot query, wait or read the time.
A forecast or made-up figure is an estimate: say so, and label its column and card accordingly.`,
      related: [{ topic: "results" }],
    },
    {
      id: "propose",
      summary: "What can be prepared for the user to save.",
      aliases: ["save", "create", "创建", "保存", "提案"],
      text: () => PROPOSAL_RULES,
      items: Object.entries(PROPOSAL_KINDS).map(([kind, text]) =>
        entry(kind, `A ${kind}.`, `${text}\n${PROPOSAL_RULES}`),
      ),
    },
    {
      id: "errors",
      summary: "What to do when a call fails.",
      aliases: ["error", "错误"],
      text: () =>
        `Change what the message names before running it again; exactly the same is not run twice. When the database is overloaded, go on with what you have. After two failures of the same kind, answer with what you have and say what is missing. Never treat a failed read as zero.${details ? "" : `\n${NOT_SHARED}`}`,
    },
    {
      id: "skills",
      summary: "How to go about a task.",
      aliases: ["workflows", "流程", "分析方法"],
      items: chatSkills().map((skill) =>
        entry(
          skill.id,
          skill.intent,
          [
            skill.intent,
            `Result: ${skill.result}`,
            `Tools: ${skill.chat.tools.join(", ")}`,
            ...skill.chat.steps.map((step, i) => `${i + 1}. ${step}`),
            ...(skill.chat.commands.length > 0
              ? ["Commands:", ...skill.chat.commands]
              : []),
            ...(skill.chat.limitations ?? []).map((x) => `Limit: ${x}`),
            ANALYSIS_PRINCIPLES.stop,
          ].join("\n"),
          {
            aliases: skill.aliases,
            related: skill.related.map((item) => ({ topic: "skills", item })),
          },
        ),
      ),
    },
  ];
}

const catalogues = new Map<boolean, readonly KnowledgeTopic[]>();

/** The same for everyone who shares the same, so it is built once. */
export function chatCatalogue(details: boolean): readonly KnowledgeTopic[] {
  let built = catalogues.get(details);
  if (!built) catalogues.set(details, (built = catalogue(details)));
  return built;
}

/** What get_help returns for arguments that the model wrote. */
export function chatHelp(
  details: boolean,
  input: string,
): { text: string; failed: boolean } {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input || "{}");
    if (!parsed || typeof parsed !== "object") throw new Error();
    args = parsed as Record<string, unknown>;
  } catch {
    return {
      text: "Error: get_help takes topic, item, search, detail, limit and cursor.",
      failed: true,
    };
  }
  const word = (key: string) =>
    typeof args[key] === "string" && args[key]
      ? (args[key] as string).slice(0, 100)
      : undefined;
  const detail = word("detail");
  const response = lookupHelp(chatCatalogue(details), {
    topic: word("topic"),
    item: word("item"),
    search: word("search"),
    cursor: word("cursor"),
    limit: typeof args.limit === "number" ? args.limit : undefined,
    detail:
      detail === "full" || detail === "schema" || detail === "brief"
        ? detail
        : undefined,
  });
  return { text: printHelp(response), failed: "error" in response };
}

import type {
  AnswerCard,
  AnswerProposal,
  ConversationPage,
} from "@/lib/ai/conversations";
import type { ChatToolCall } from "@/lib/edge/ai/chat-api";
import {
  currentInvocationLogger,
  errorLogData,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import type { AgentSite } from "./access";
import { canReuse, type CliResults, createCli } from "./cli";
import { readablePageFilter } from "./details";
import type { CallOutcome } from "./outcome";
import type { Failures } from "./store";
import { type CliResult, printResult, usedResults } from "./table";
import {
  AGENT_TOOL_NAMES,
  type AgentToolName,
  argumentOf,
  callKey,
  isAgentTool,
  listIn,
  toolInput,
} from "./tool-registry";

/** After this many failures in a row the model is told to come to an end. */
const MANY_FAILURES = 4;
/** After this many nothing more is run for it. */
const MAX_FAILURES = 8;
const STOP = "Answer now with what you have, and say what is missing.";

export interface ToolContext {
  env: Env;
  userId: string;
  /** What the user may read at this moment. */
  sites: readonly AgentSite[];
  /** Whether an administrator shares event properties, regions and cities. */
  details: boolean;
  page: ConversationPage;
  now: number;
  signal: AbortSignal;
  results: CliResults;
  /** What did not work before in the same answer. */
  failures: Failures;
  saveCard: (card: AnswerCard) => void;
  /** A card of the conversation. */
  card: (id: string) => AnswerCard | null;
  saveProposal: (proposal: Omit<AnswerProposal, "created">) => void;
}

/** Of many commands only some may run at a time. */
interface ToolPart {
  from: number;
  count: number;
  /** What the ones before returned. */
  before?: string;
}

/** Runs a call, unless it cannot be expected to work any more. */
export async function runTool(
  call: ChatToolCall,
  context: ToolContext,
  part?: ToolPart,
): Promise<ToolResult> {
  const { calls, inRow } = context.failures;
  if (inRow >= MAX_FAILURES)
    return refused(
      "not_run",
      `this was not run, as the last ${inRow} calls failed. ${STOP}`,
    );
  const result = calls.has(callKey(call))
    ? refused(
        "not_run",
        "this was not run, as exactly the same failed before. Change it, or answer with what you have.",
      )
    : await runOnce(call, context, part);
  return result.failed &&
    !("next" in result && result.next !== undefined) &&
    inRow + 1 >= MANY_FAILURES &&
    !/^\[r\d+\]/m.test(`${part?.before ?? ""}\n${result.text}`)
    ? {
        ...result,
        text: `${result.text}\n\n${inRow + 1} calls in a row failed. ${STOP}`,
      }
    : result;
}

interface ToolOutput {
  text: string;
  failed: boolean;
  next?: number;
  errors?: CallOutcome["lines"];
}

type ToolResult = Omit<ToolOutput, "errors"> & { outcome: CallOutcome };

const refused = (
  code: NonNullable<CallOutcome["code"]>,
  message: string,
  retryable = false,
): ToolResult => ({
  text: `Error: ${message}`,
  failed: true,
  outcome: { code, retryable, partial: false, lines: [] },
});

type ToolHandler = (
  input: string,
  context: ToolContext,
  part?: ToolPart,
) => Promise<ToolOutput>;

const commonOf = ({
  env,
  userId,
  sites,
  details,
  page,
  now,
  signal,
  results,
}: ToolContext) => ({
  env,
  userId,
  sites,
  details,
  page: {
    siteId: page.siteId ?? undefined,
    from: page.from,
    to: page.to,
    filter: readablePageFilter(page.filter, details) ?? undefined,
  },
  timeZone: page.timeZone,
  now,
  signal,
  results,
});

/** One for each tool of the registry. */
const HANDLERS: Record<AgentToolName, ToolHandler> = {
  async cli(input, context, part) {
    const { text, failed, next, errors } = await createCli({
      ...commonOf(context),
      failed: context.failures.lines,
    }).exec(input, part);
    return { text, failed: failed > 0, next, errors };
  },

  async run_js(input, { sites, now, results, page }) {
    // Most requests never need the interpreter.
    const { runJs } = await import("./run-js");
    const get = (id: string) => {
      const result = results.get(id);
      return result && canReuse(result, sites) ? result : undefined;
    };
    const { table, text, failed } = await runJs(
      input,
      { get, ids: () => results.ids() },
      now,
    );
    if (!table) return { text, failed };
    const used = usedResults(input).flatMap((id) => get(id) ?? []);
    const times = used.flatMap(({ range }) => range ?? []);
    const kept: CliResult = {
      ...table,
      title: "run_js",
      head: [...new Set(used.map(({ head }) => head))].slice(0, 3).join("; "),
      ...(times.length === used.length && {
        range: {
          from: Math.min(...times.map(({ from }) => from)),
          to: Math.max(...times.map(({ to }) => to)),
        },
      }),
      siteIds: [...new Set(used.flatMap(({ siteIds }) => siteIds))],
      // A part stays a part, whatever is worked out of it.
      more: used.some(({ more }) => more),
      notes: [],
      // Code can make up any number, whatever it names.
      meta: {
        version: 1,
        nature: "derived",
        precision: "unknown",
        timeZone: used[0]?.meta?.timeZone ?? page.timeZone,
        readAt: now,
        from: usedResults(input).filter((id) => get(id)),
      },
    };
    // More rows are not to be had by asking for this one again.
    const shown = {
      ...kept,
      more: false,
      notes: [
        ...(kept.more
          ? ["It comes from a result that does not have all rows."]
          : []),
        ...(new Set(used.flatMap(({ meta }) => meta?.timeZone ?? [])).size > 1
          ? ["It mixes results of different time zones."]
          : []),
      ],
    };
    return {
      text: [text, printResult(results.add(kept), shown)]
        .filter(Boolean)
        .join("\n\n"),
      failed,
    };
  },

  async cards(input, context, part) {
    const { createCards } = await import("./cards");
    return createCards({ ...commonOf(context), save: context.saveCard }).exec(
      listIn(input),
      part,
    );
  },

  async propose(input, context) {
    const { createProposals } = await import("./proposals");
    return createProposals({
      ...commonOf(context),
      card: context.card,
      save: context.saveProposal,
    }).exec(listIn(input));
  },

  async get_help(input, { details }) {
    const { chatHelp } = await import("./knowledge");
    return chatHelp(details, input);
  },
};

/**
 * Runs one call of the model. Mistakes come back as text for the model. Of many
 * commands only some may run now; then `next` is the one to go on with.
 */
async function runOnce(
  call: ChatToolCall,
  context: ToolContext,
  part?: ToolPart,
): Promise<ToolResult> {
  const { name } = call.function;
  if (!isAgentTool(name))
    return refused(
      "unknown_tool",
      `there is no tool ${name}. Use ${AGENT_TOOL_NAMES.join(", ")}.`,
    );
  const { input, valid } = toolInput(call);
  if (!valid) {
    const argument = argumentOf(name);
    return refused(
      "invalid_arguments",
      `the arguments are not JSON with ${argument ? `"${argument}" and ` : ""}"why". Shorter arguments may help.`,
    );
  }
  const known = context.results.ids().length;
  try {
    const { errors = [], ...result } = await HANDLERS[name](
      input,
      context,
      part,
    );
    return {
      ...result,
      outcome: {
        ...(result.failed && { code: "rejected" as const }),
        retryable:
          errors.length > 0 && errors.every(({ retryable }) => retryable),
        partial: context.results.ids().length > known,
        lines: errors,
      },
    };
  } catch (error) {
    if (context.signal.aborted) throw error;
    currentInvocationLogger()?.warn("ai.agent.tool_failed", {
      tool: name,
      ...errorLogData(error),
    });
    return refused(
      "unavailable",
      "this could not be read now. Try once more, or answer with what you have and say what is missing.",
      true,
    );
  }
}

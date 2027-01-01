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
import {
  callKey,
  type Failures,
  isAgentTool,
  listIn,
  TOOL_INPUTS,
  toolInput,
} from "./store";
import { type CliResult, printResult, usedResults } from "./table";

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
): Promise<{ text: string; failed: boolean; next?: number }> {
  const { calls, inRow } = context.failures;
  if (inRow >= MAX_FAILURES)
    return {
      text: `Error: this was not run, as the last ${inRow} calls failed. ${STOP}`,
      failed: true,
    };
  const result = calls.has(callKey(call))
    ? {
        text: "Error: this was not run, as exactly the same failed before. Change it, or answer with what you have.",
        failed: true,
      }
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

/**
 * Runs one call of the model. Mistakes come back as text for the model. Of many
 * commands only some may run now; then `next` is the one to go on with.
 */
async function runOnce(
  call: ChatToolCall,
  context: ToolContext,
  part?: ToolPart,
): Promise<{ text: string; failed: boolean; next?: number }> {
  const { name } = call.function;
  if (!isAgentTool(name))
    return {
      text: `Error: there is no tool ${name}. Use ${Object.keys(TOOL_INPUTS).join(", ")}.`,
      failed: true,
    };
  const { input, valid } = toolInput(call);
  if (!valid)
    return {
      text: `Error: the arguments are not JSON with "${TOOL_INPUTS[name]}" and "why". Shorter arguments may help.`,
      failed: true,
    };
  const { env, userId, sites, details, page, now, signal, results } = context;
  try {
    if (name === "run_js") {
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
      };
      // More rows are not to be had by asking for this one again.
      const shown = {
        ...kept,
        more: false,
        notes: kept.more
          ? ["It comes from a result that does not have all rows."]
          : [],
      };
      return {
        text: [text, printResult(results.add(kept), shown)]
          .filter(Boolean)
          .join("\n\n"),
        failed,
      };
    }
    const common = {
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
    };
    if (name === "cards") {
      const { createCards } = await import("./cards");
      return await createCards({ ...common, save: context.saveCard }).exec(
        listIn(input),
        part,
      );
    }
    if (name === "propose") {
      const { createProposals } = await import("./proposals");
      return await createProposals({
        ...common,
        card: context.card,
        save: context.saveProposal,
      }).exec(listIn(input));
    }
    const { text, failed, next } = await createCli({
      ...common,
      failed: context.failures.lines,
    }).exec(input, part);
    return { text, failed: failed > 0, next };
  } catch (error) {
    if (signal.aborted) throw error;
    currentInvocationLogger()?.warn("ai.agent.tool_failed", {
      tool: name,
      ...errorLogData(error),
    });
    return {
      text: "Error: this could not be read now. Try once more, or answer with what you have and say what is missing.",
      failed: true,
    };
  }
}

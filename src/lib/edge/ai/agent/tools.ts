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
import { isAgentTool, listIn, TOOL_INPUTS, toolInput } from "./store";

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
  saveCard: (card: AnswerCard) => void;
  /** A card of the conversation. */
  card: (id: string) => AnswerCard | null;
  saveProposal: (proposal: Omit<AnswerProposal, "created">) => void;
}

/**
 * Runs one call of the model. Mistakes come back as text for the model. Of many
 * commands only some may run now; then `next` is the one to go on with.
 */
export async function runTool(
  call: ChatToolCall,
  context: ToolContext,
  part?: { from: number; count: number },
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
      return await runJs(
        input,
        {
          get: (id) => {
            const result = results.get(id);
            return result && canReuse(result, sites) ? result : undefined;
          },
          ids: () => results.ids(),
        },
        now,
      );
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
    const { text, failed, next } = await createCli(common).exec(input, part);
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

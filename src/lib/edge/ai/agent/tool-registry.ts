// The tools of the built-in assistant, in one place: what the model gets, how
// its arguments are read and what tells two calls apart. tools.ts runs them.

import type { ChatTool, ChatToolCall } from "@/lib/edge/ai/chat-api";

import { cardsDescription } from "./card-help";
import { cliDescription } from "./cli-help";
import { PROPOSE_HELP } from "./propose-help";

interface AgentTool {
  /** The argument that says what to do, or null where all of them do. */
  argument: string | null;
  /** Completes "What this ..., for the user". */
  why: string;
  description: (details: boolean) => string;
  properties: Record<string, object>;
}

/** The order is the one of the list that the model gets, so it stays. */
const REGISTRY = {
  cli: {
    argument: "commands",
    why: "looks up",
    description: cliDescription,
    properties: { commands: { type: "string" } },
  },
  run_js: {
    argument: "code",
    why: "works out",
    description: () =>
      "Runs JavaScript over results you already have, for sums, shares, averages, rankings and forecasts. r1.rows is a list of objects whose keys are the columns of result r1. change(now, before) gives a percentage; day('2026-12-27') gives the weekday, 0 is Sunday. End with a value or use console.log. A list of objects with plain values at the end becomes a new result, which a card can draw; write days as 2026-12-27. Each run starts empty: only results stay, no variables. It cannot query, wait or read the time.",
    properties: { code: { type: "string" } },
  },
  cards: {
    argument: "cards",
    why: "shows",
    description: cardsDescription,
    properties: { cards: { type: "array", items: { type: "object" } } },
  },
  propose: {
    argument: "proposals",
    why: "prepares",
    description: () => PROPOSE_HELP,
    properties: { proposals: { type: "array", items: { type: "object" } } },
  },
  get_help: {
    argument: null,
    why: "reads about",
    description: () =>
      'Explains your own tools. Common reads and charts need no help: call it for a form you are not sure of, or when an error names a topic. Topics: cli, filter, metrics, ranges, cards, results, run_js, propose, errors, skills (how to go about a task). Without arguments it lists them; search finds an entry. Example: {"topic":"filter","item":"whole","detail":"full"}',
    properties: {
      topic: { type: "string" },
      item: { type: "string" },
      search: { type: "string" },
      detail: { type: "string", enum: ["brief", "full", "schema"] },
      limit: { type: "integer" },
      cursor: { type: "string" },
    },
  },
} satisfies Record<string, AgentTool>;

export type AgentToolName = keyof typeof REGISTRY;
export const AGENT_TOOL_NAMES = Object.keys(REGISTRY) as AgentToolName[];

export const isAgentTool = (name: string): name is AgentToolName =>
  Object.hasOwn(REGISTRY, name);

export const argumentOf = (name: AgentToolName): string | null =>
  REGISTRY[name].argument;

const toolsOf = (details: boolean): readonly ChatTool[] =>
  AGENT_TOOL_NAMES.map((name) => {
    const { argument, why, description, properties }: AgentTool =
      REGISTRY[name];
    return {
      type: "function",
      function: {
        name,
        description: description(details),
        parameters: {
          type: "object",
          properties: {
            ...properties,
            why: {
              type: "string",
              description: `What this ${why}, for the user, in the language of the question. A few words.`,
            },
          },
          required: argument ? [argument, "why"] : ["why"],
        },
      },
    };
  });

const TOOLS = { shared: toolsOf(true), usual: toolsOf(false) };
/** The same for everyone on an instance, as one administrator decides. */
export const agentTools = (details: boolean) =>
  details ? TOOLS.shared : TOOLS.usual;

function argumentsOf(call: ChatToolCall): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(call.function.arguments || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Cut off, or not JSON at all.
    return null;
  }
}

/** Reads what the model wrote as arguments, which can be anything. */
export function toolInput(call: ChatToolCall): {
  why: string;
  input: string;
  valid: boolean;
} {
  const args = argumentsOf(call);
  const { name } = call.function;
  const argument = isAgentTool(name) ? argumentOf(name) : "commands";
  const { why, ...others } = args ?? {};
  let given: unknown = argument === null ? others : others[argument];
  if (
    (argument === null || name === "cards" || name === "propose") &&
    typeof given === "object" &&
    given !== null
  )
    given = JSON.stringify(given);
  const input = typeof given === "string" ? given : "";
  return {
    why: typeof why === "string" ? why.trim().slice(0, 200) : "",
    input,
    valid: args !== null && typeof given === "string",
  };
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, x]) => [key, sorted(x)]),
        )
      : value;

/** What makes two calls the same, whatever the words for the user say. */
export function callKey(call: ChatToolCall): string {
  const { name, arguments: given } = call.function;
  const args = argumentsOf(call);
  if (!args) return `${name} ${given}`;
  const { why: _why, ...others } = args;
  return `${name} ${JSON.stringify(sorted(others))}`;
}

/** The cards or proposals of a call. */
export function listIn(input: string): unknown {
  try {
    const list: unknown = JSON.parse(input);
    return list;
  } catch {
    return undefined;
  }
}

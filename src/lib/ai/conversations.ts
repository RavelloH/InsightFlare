import { z } from "zod";

import type { TypedDataset } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";

import type { ChatFailure } from "./chat-provider";

/** The name of conversations in the usage of the language model. */
export const AI_CONVERSATION_FEATURE = "conversation";
export const MAX_QUESTION_LENGTH = 4_000;
export const MAX_CONVERSATION_TITLE = 80;
/** Counted from the last question. */
export const CONVERSATION_RETENTION_DAYS = 30;
/** Answers that one user can have in progress. */
export const MAX_RUNNING_ANSWERS = 2;
/** Requests to the model before the user is asked whether to go on. */
export const ROUNDS_PER_ANSWER = 20;

/** Where the user was when the question was asked. */
export const ConversationPageSchema = z.strictObject({
  siteId: z.string().min(1).max(120).nullable(),
  from: z.number().int().nonnegative(),
  to: z.number().int().positive(),
  /** In the filter language. Null without a filter. */
  filter: z.string().min(1).max(8_000).nullable(),
  timeZone: z.string().min(1).max(100),
});
export type ConversationPage = z.infer<typeof ConversationPageSchema>;

const question = z.string().trim().min(1).max(MAX_QUESTION_LENGTH);
const turnId = z.number().int().positive();
export const ConversationCreateSchema = z
  .strictObject({ question, page: ConversationPageSchema })
  .refine(({ page }) => page.from < page.to);
export const ConversationActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("ask"),
    question,
    page: ConversationPageSchema,
    /** The last question, which this one takes the place of. */
    replaces: turnId.optional(),
  }),
  /** Goes on after a pause, a failure or a stop. */
  z.strictObject({ action: z.literal("continue"), turnId }),
  z.strictObject({ action: z.literal("stop"), turnId }),
  z.strictObject({
    action: z.literal("rename"),
    title: z.string().trim().min(1).max(MAX_CONVERSATION_TITLE),
  }),
  z.strictObject({ action: z.literal("read") }),
]);
export type ConversationAction = z.infer<typeof ConversationActionSchema>;

export type AnswerStatus = "running" | "paused" | "done" | "stopped" | "failed";
export type AnswerFailure =
  | ChatFailure
  | "daily_limit"
  | "user_limit"
  | "provider_exhausted"
  /** The connection was removed or switched off. */
  | "unavailable"
  | "empty"
  | "interrupted";

export interface AnswerStep {
  /** Of the call of the tool. */
  id: string;
  tool: "cli" | "run_js" | "cards" | "other";
  /** Written by the model for the user. */
  why: string;
  /** The commands, the code, or the cards as JSON. */
  input: string;
  state: "running" | "done" | "failed";
}

/** Where an answer shows a card. */
export const CARD_MARK = /\[\[card:([A-Za-z][A-Za-z0-9_-]{0,39})\]\]/g;

/** A card as an answer keeps it: what it reads, and what it read. */
export interface AnswerCard {
  id: string;
  card: DashboardCardV2;
  size: CardSize;
  window: {
    from: number;
    to: number;
    timeZone: string;
    interval: "hour" | "day" | "week" | "month";
  };
  /** The ones it reads, by their names at that time. */
  sites: { id: string; name: string }[];
  /** What the chart is drawn from. */
  datasets: readonly TypedDataset[];
  /** The same of the period before. */
  reference: readonly TypedDataset[];
}

export interface ConversationTurn {
  id: number;
  question: string;
  page: ConversationPage;
  status: AnswerStatus;
  /** Why it failed. */
  failure: AnswerFailure | null;
  /** The answer was longer than the model may write. */
  cut: boolean;
  steps: AnswerStep[];
  /** The answer, or what there is of it. */
  text: string;
  /** The ones that the text shows, once it is complete. */
  cards: AnswerCard[];
  createdAt: number;
  finishedAt: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  askedAt: number;
  running: boolean;
  /** Finished while nobody was looking. */
  unread: boolean;
  /** What the last question was about. Null is all sites. */
  siteId: string | null;
}

export interface ConversationDetail {
  conversation: ConversationSummary;
  turns: ConversationTurn[];
}

export interface ConversationList {
  /** False when no language model is set up. Old ones can still be read. */
  available: boolean;
  conversations: ConversationSummary[];
}

export type AskRefusal =
  /** No language model is set up. */
  | "unavailable"
  | "not_found"
  /** This conversation still answers the question before. */
  | "busy"
  | "too_many"
  /** Only the last question can be replaced or continued. */
  | "not_last";

export type ConversationActionResult =
  | { ok: true; conversation: ConversationSummary; turn?: ConversationTurn }
  | { ok: false; reason: AskRefusal };

/** What the server pushes. Each event stands alone, and none is repeated. */
export type ConversationEvent =
  | { type: "conversation"; conversation: ConversationSummary }
  | { type: "deleted"; conversationId: string | null }
  | { type: "turn"; conversationId: string; turn: ConversationTurn }
  /**
   * A piece of the answer. When `at` is not the length of the text so far, the
   * client missed something and has to read the conversation again.
   */
  | {
      type: "text";
      conversationId: string;
      turnId: number;
      at: number;
      text: string;
    };

import type {
  AnswerFailure,
  ConversationPage,
  ConversationSummary,
  ConversationTurn,
} from "@/lib/ai/conversations";
import { startOfZonedDay } from "@/lib/analytics/time-zone";
import type { AppMessages } from "@/lib/i18n/messages";

type FailureText = keyof AppMessages["conversations"]["failures"];

const FAILURES: Partial<Record<AnswerFailure, FailureText>> = {
  daily_limit: "daily_limit",
  user_limit: "user_limit",
  provider_exhausted: "credit",
  no_credit: "credit",
  rate_limited: "busy",
  unreachable: "connection",
  server_error: "connection",
  timeout: "timeout",
  unavailable: "unavailable",
  empty: "empty",
  interrupted: "interrupted",
  too_long: "interrupted",
};

/** What a user can do about it. The rest is for whoever set the service up. */
export const failureText = (failure: AnswerFailure | null): FailureText =>
  failure === null ? "interrupted" : (FAILURES[failure] ?? "setup");

/** What the agent does now, of the steps that say so. */
export const runningStep = (
  turn: Pick<ConversationTurn, "steps"> | undefined,
) => turn?.steps.filter(({ state }) => state === "running").at(-1);

/**
 * What is sent with the next question. Where no site is open, it goes on with
 * the site of the question before, and with what was open there.
 */
export function nextPage(
  now: ConversationPage,
  turns: readonly Pick<ConversationTurn, "page">[],
): ConversationPage {
  const before = turns.at(-1)?.page;
  return now.siteId === null &&
    now.place === null &&
    (before?.siteId || before?.place)
    ? {
        ...now,
        siteId: before.siteId,
        filter: before.filter,
        place: before.place,
      }
    : now;
}

const QUESTION =
  /[?？]\s*$|^(?:how|why|what|which|who|when|where|is|are|was|were|did|does|do|can)\b\S*\s+\S|^(?:compare|show|list)\b.+\s|为什么|為什麼|为何|為何|怎么|怎麼|怎样|怎樣|如何|多少|哪[个些里天种]|哪[個裡種]|什么|什麼|是否|有没有|有沒有|[吗嗎呢]\s*$|なぜ|どの|どこ|どう|いつ|いくつ|何[がをの人件回]|ですか|ますか/iu;

/** Whether a search reads like a question to the agent. */
export const isQuestion = (text: string): boolean =>
  text.trim().length > 3 && QUESTION.test(text.trim());

const DAY_MS = 86_400_000;

/** Whether a range covers hours, and not a day from its start. */
export const isPartOfDay = ({
  from,
  to,
  timeZone,
}: Pick<ConversationPage, "from" | "to" | "timeZone">): boolean =>
  to - from <= DAY_MS &&
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(from) !== "00:00";

const GROUPS = ["today", "yesterday", "week", "earlier"] as const;

/** The conversations by the day of their last question, without empty groups. */
export function groupConversations(
  conversations: readonly ConversationSummary[],
  now: number,
  timeZone: string,
): { key: (typeof GROUPS)[number]; items: ConversationSummary[] }[] {
  const today = startOfZonedDay(now, timeZone);
  const yesterday = startOfZonedDay(today - 1, timeZone);
  const groupOf = ({ askedAt }: ConversationSummary) =>
    askedAt >= today
      ? "today"
      : askedAt >= yesterday
        ? "yesterday"
        : askedAt >= today - 7 * DAY_MS
          ? "week"
          : "earlier";
  return GROUPS.map((key) => ({
    key,
    items: conversations.filter((item) => groupOf(item) === key),
  })).filter(({ items }) => items.length > 0);
}

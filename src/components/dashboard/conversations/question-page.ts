import { useMemo } from "react";

import {
  type SourceCatalog,
  uniqueSiteNames,
  useSourceCatalog,
} from "@/components/dashboard/custom-dashboards/source-catalog";
import { useDashboardTimeQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { nextPage } from "@/lib/ai/conversation-client/text";
import type {
  ConversationPage,
  ConversationTurn,
} from "@/lib/ai/conversations";
import {
  type RangePreset,
  resolveTimeWindow,
} from "@/lib/dashboard/query-state";

import {
  type QuestionChoice,
  useConversations,
} from "./conversations-provider";

/** All sites that the user can ask about, also where the page shows one team. */
export function useConversationSites(): SourceCatalog & {
  nameOf: (siteId: string) => string | undefined;
} {
  const { userId, teams, siteName } = useConversations();
  const catalog = useSourceCatalog(userId, teams);
  return useMemo(() => {
    const names = uniqueSiteNames(catalog.sites);
    return {
      ...catalog,
      nameOf: (siteId) => names.get(siteId) ?? siteName(siteId),
    };
  }, [catalog, siteName]);
}

export interface QuestionPage {
  page: ConversationPage;
  range: RangePreset;
  choose: (
    part: Pick<
      QuestionChoice,
      "siteId" | "range" | "withoutFilter" | "withoutPlace"
    >,
  ) => void;
}

/** What is sent with the next question: what is on the page, or was chosen. */
export function useQuestionPage(
  id: string | null,
  turns: readonly ConversationTurn[],
): QuestionPage {
  const { page: now, choice: anyChoice, setChoice } = useConversations();
  const { range } = useDashboardTimeQuery();
  const subject = JSON.stringify([
    now.siteId,
    now.filter,
    now.place,
    range,
    // The other ranges move on with the clock.
    range === "custom" && [now.from, now.to],
  ]);
  const choice =
    anyChoice?.id === id && anyChoice.subject === subject ? anyChoice : null;
  const usual = nextPage(now, turns);
  const page = { ...usual };
  if (choice?.siteId !== undefined) page.siteId = choice.siteId;
  // A filter is about the site it was made on.
  if (choice?.withoutFilter || page.siteId !== usual.siteId) page.filter = null;
  if (choice?.withoutPlace || page.siteId !== usual.siteId) page.place = null;
  if (choice?.range) {
    const { from, to } = resolveTimeWindow(choice.range, choice.at, {
      timeZone: now.timeZone,
    });
    Object.assign(page, { from, to });
  }
  return {
    page,
    range: choice?.range ?? range,
    choose: (part) =>
      setChoice({ ...choice, ...part, id, subject, at: Date.now() }),
  };
}

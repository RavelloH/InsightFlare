import { type ComponentProps, useMemo, useState } from "react";

import { AddCardDialog } from "@/components/dashboard/custom-dashboards/add-card-dialog";
import { useSourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import type { AnswerCard } from "@/lib/ai/conversations";

import { useConversations } from "./conversations-provider";

type Props = {
  cards: readonly Pick<AnswerCard, "card" | "size">[];
  name: string;
} & Pick<
  ComponentProps<typeof AddCardDialog>,
  "open" | "onOpenChange" | "onAdded"
>;

function Dialog({ cards, name, ...state }: Props) {
  const { locale, messages, userId, teams } = useConversations();
  const catalog = useSourceCatalog(userId, teams);
  const item = useMemo(() => ({ cards, name }), [cards, name]);
  return (
    <AddCardDialog
      {...state}
      item={item}
      userId={userId}
      catalog={catalog}
      dashboardHref={(id, teamId) => {
        const slug = teams.find((team) => team.id === teamId)?.slug;
        return `/${locale}/app${slug ? `/${slug}` : ""}/dashboards/${id}`;
      }}
      messages={messages}
    />
  );
}

/** Puts cards of an answer on a dashboard. Reads nothing before it is opened. */
export function SaveCardsDialog(props: Props) {
  const [opened, setOpened] = useState(props.open);
  if (props.open && !opened) setOpened(true);
  return opened ? <Dialog {...props} /> : null;
}

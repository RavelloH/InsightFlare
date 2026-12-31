import { createFileRoute, notFound } from "@tanstack/react-router";

import { ConversationsPage } from "@/components/dashboard/conversations/conversations-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/conversations/{-$conversationId}",
)({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.conversations.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { conversationId } = Route.useParams();
  return <ConversationsPage id={conversationId ?? null} />;
}

import { lazy, Suspense } from "react";
import { AnimatePresence } from "motion/react";

import { useConversations } from "@/components/dashboard/conversations/conversations-provider";

const ConversationPanel = lazy(
  () => import("@/components/dashboard/conversations/conversation-panel"),
);

/** Beside every page but the one that shows the conversation itself. */
export function ConversationPanelHost() {
  const { panel, opened } = useConversations();
  return (
    <Suspense fallback={null}>
      <AnimatePresence>
        {panel && opened === undefined ? (
          <ConversationPanel key="panel" panel={panel} />
        ) : null}
      </AnimatePresence>
    </Suspense>
  );
}

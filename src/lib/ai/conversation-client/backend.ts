import type {
  ConversationAction,
  ConversationActionResult,
  ConversationDetail,
  ConversationEvent,
  ConversationList,
  ConversationPage,
} from "@/lib/ai/conversations";

export interface ConversationListener {
  onEvent: (event: ConversationEvent) => void;
  /** What happened before is not sent again, so it has to be read. */
  onOpen: () => void;
  onClose: () => void;
}

/** Where the conversations are: the server, or this tab in the demo. */
export interface ConversationBackend {
  list(signal?: AbortSignal): Promise<ConversationList>;
  /** Null when there is no such conversation. */
  detail(id: string, signal?: AbortSignal): Promise<ConversationDetail | null>;
  create(input: {
    question: string;
    page: ConversationPage;
  }): Promise<ConversationActionResult>;
  act(
    id: string,
    action: ConversationAction,
  ): Promise<ConversationActionResult>;
  /** Null deletes all of them. */
  remove(id: string | null): Promise<void>;
  /** What a step of an answer read. */
  output(
    id: string,
    turnId: number,
    stepId: string,
    signal?: AbortSignal,
  ): Promise<string>;
  /** Returns how to stop listening. */
  listen(listener: ConversationListener): () => void;
}

import type { ConversationEvent } from "@/lib/ai/conversations";

import type { ConversationListener } from "./backend";

const PING_MS = 25_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;

/** Listens over as many connections as it takes, until it is told to stop. */
export function listenToConversations(
  url: string,
  { onEvent, onOpen, onClose }: ConversationListener,
): () => void {
  let retry = FIRST_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let end = () => {};

  const connect = () => {
    const socket = new WebSocket(url);
    let over = false;
    let answered = true;
    end = () => {
      over = true;
      clearInterval(ping);
      socket.close();
    };
    const lost = () => {
      if (over) return;
      end();
      onClose();
      timer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, LAST_RETRY_MS);
    };
    const ping = setInterval(() => {
      // A connection can be gone without anyone saying so.
      if (!answered) return lost();
      answered = false;
      if (socket.readyState === WebSocket.OPEN) socket.send("ping");
    }, PING_MS);
    socket.onopen = () => {
      if (!over) onOpen();
    };
    socket.onmessage = ({ data }) => {
      if (over) return;
      answered = true;
      retry = FIRST_RETRY_MS;
      if (data !== "pong")
        onEvent(JSON.parse(String(data)) as ConversationEvent);
    };
    socket.onclose = lost;
  };

  connect();
  return () => {
    clearTimeout(timer);
    end();
  };
}

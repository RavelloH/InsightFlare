import type {
  ConversationActionResult,
  ConversationDetail,
  ConversationList,
} from "@/lib/ai/conversations";
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";

import type { ConversationBackend } from "./backend";
import { listenToConversations } from "./socket";

const PATH = "/api/private/ai/conversations";
const pathOf = (id: string) => `${PATH}/${encodeURIComponent(id)}`;

const read = async <T>(path: string, signal?: AbortSignal) =>
  (
    await fetchPrivateJson<{ data: T }>(path, undefined, {
      signal,
      // Read again right after a change, so an earlier read must not answer.
      dedupe: false,
    })
  ).data;

const write = async <T>(
  path: string,
  method: "POST" | "DELETE",
  body?: unknown,
) =>
  (await fetchPrivateJsonMutate<{ data: T }>(path, method, undefined, body))
    .data;

export const serverConversations: ConversationBackend = {
  list: (signal) => read<ConversationList>(PATH, signal),
  detail: (id, signal) =>
    read<ConversationDetail>(pathOf(id), signal).catch((error: Error) => {
      if (error.message.startsWith("Request failed (404 ")) return null;
      throw error;
    }),
  create: (input) => write<ConversationActionResult>(PATH, "POST", input),
  act: (id, action) =>
    write<ConversationActionResult>(pathOf(id), "POST", action),
  remove: async (id) => {
    await write(id === null ? PATH : pathOf(id), "DELETE");
  },
  output: async (id, turnId, stepId, signal) =>
    (
      await read<{ text: string }>(
        `${pathOf(id)}/turns/${turnId}/steps/${encodeURIComponent(stepId)}`,
        signal,
      )
    ).text,
  listen: (listener) =>
    listenToConversations(
      `${window.location.origin.replace(/^http/, "ws")}${PATH}/socket`,
      listener,
    ),
};

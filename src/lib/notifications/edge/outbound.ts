/** `unknown`: the request left, and whether it arrived cannot be told. */
export type NotificationSendOutcome =
  "accepted" | "retryable" | "permanent" | "unknown";

export interface NotificationSendResult {
  outcome: NotificationSendOutcome;
  status?: number;
  retryAfterSeconds?: number;
}

export interface NotificationResponse extends NotificationSendResult {
  /** The start of the answer, for providers that report failures inside it. */
  body: string;
}

const TIMEOUT_MS = 10_000;
const RESPONSE_LIMIT = 16_384;

async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (size < RESPONSE_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    /* The status has already been answered. */
  }
  await reader.cancel().catch(() => {});
  return text;
}

function outcomeOfStatus(status: number): NotificationSendOutcome {
  if (status >= 200 && status < 300) return "accepted";
  if (status === 408 || status === 429 || status >= 500) return "retryable";
  return "permanent";
}

/**
 * The only way notifications leave for a channel. Redirects are not followed, so
 * credentials stay with the address they were saved for. Nothing is logged.
 */
export async function postNotification(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<NotificationResponse> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal,
    });
  } catch {
    return { outcome: signal.aborted ? "unknown" : "retryable", body: "" };
  }
  const retryAfter = Number(response.headers.get("retry-after"));
  return {
    outcome: outcomeOfStatus(response.status),
    status: response.status,
    ...(retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    body: await readStart(response),
  };
}

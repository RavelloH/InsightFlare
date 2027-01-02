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
      const start = value.subarray(0, RESPONSE_LIMIT - size);
      size += start.byteLength;
      text += decoder.decode(start, { stream: true });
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

/** Retry-After is either a number of seconds or a date. */
function secondsToWait(value: string | null): number {
  const seconds = Number(value);
  return Number.isNaN(seconds)
    ? Math.ceil((Date.parse(value!) - Date.now()) / 1000)
    : seconds;
}

/**
 * The only way notifications leave for a channel. Redirects are not followed, so
 * credentials stay with the address they were saved for. Nothing is logged.
 */
export async function postNotification(
  url: string,
  headers: Record<string, string>,
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResponse> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal,
    });
  } catch {
    // The connection can break after the receiver has taken the request.
    return { outcome: "unknown", body: "" };
  }
  const retryAfter = secondsToWait(response.headers.get("retry-after"));
  return {
    outcome: outcomeOfStatus(response.status),
    status: response.status,
    ...(retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    body: await readStart(response),
  };
}

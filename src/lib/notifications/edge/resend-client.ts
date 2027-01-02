import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import {
  type NotificationSendResult,
  postNotification,
} from "@/lib/notifications/edge/outbound";
import { safeParseRecord } from "@/lib/notifications/json";

const RESEND_EMAILS_API_URL = "https://api.resend.com/emails";
const NETWORK_ERROR_MESSAGE = "Unable to reach Resend email API";

export interface ResendEmailPayload {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  reply_to?: string;
}

export interface ResendSendResult extends NotificationSendResult {
  providerMessageId: string;
  /** Without addresses, so that it can be stored and shown. */
  errorMessage: string;
}

export function buildResendFromAddress(input: {
  fromName: string;
  fromEmail: string;
}): string {
  const name = input.fromName.trim();
  if (!name) return input.fromEmail;
  const escaped = name.replace(/["\\]/g, "");
  return `${escaped} <${input.fromEmail}>`;
}

export function sanitizeProviderError(value: unknown): string {
  if (!value || typeof value !== "object") {
    return clampString(String(value || "provider_error"), 180);
  }
  const record = value as Record<string, unknown>;
  const message =
    (typeof record.message === "string" && record.message) ||
    (typeof record.error === "string" && record.error) ||
    (typeof record.name === "string" && record.name) ||
    "provider_error";
  return clampString(message.replace(/[^\s"'()<>]+@[^\s"'()<>]+/g, "***"), 180);
}

/**
 * Asks Resend once. Whoever wants another try keeps the request and its key and
 * calls again later; Resend knows a key for 24 hours.
 */
export async function sendResendOnce(
  env: Env,
  apiKey: string,
  request: ResendEmailPayload,
  idempotencyKey?: string,
  fetchImpl?: typeof fetch,
): Promise<ResendSendResult> {
  const url =
    env.INSIGHTFLARE_E2E === "1"
      ? env.INSIGHTFLARE_E2E_RESEND_API_URL
      : RESEND_EMAILS_API_URL;
  if (!url) {
    return {
      outcome: "permanent",
      providerMessageId: "",
      errorMessage: "E2E Resend mock URL is required",
    };
  }
  const { body, ...result } = await postNotification(
    url,
    {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    JSON.stringify(request),
    fetchImpl,
  );
  const payload = safeParseRecord(body);
  if (result.outcome === "accepted") {
    return {
      ...result,
      providerMessageId:
        typeof payload.id === "string" ? clampString(payload.id, 120) : "",
      errorMessage: "",
    };
  }
  return {
    ...result,
    // The first request with this key is still being answered.
    ...(result.status === 409 &&
    payload.name === "concurrent_idempotent_requests"
      ? { outcome: "retryable" as const }
      : {}),
    providerMessageId: "",
    errorMessage:
      result.outcome === "unknown"
        ? NETWORK_ERROR_MESSAGE
        : sanitizeProviderError(payload),
  };
}

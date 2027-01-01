import {
  type NotificationChart,
  notificationChartOf,
} from "@/lib/notifications/chart";
import {
  decodeNotificationChart,
  drawNotificationChart,
  encodeNotificationChart,
  notificationChartShape,
  type NotificationTone,
} from "@/lib/notifications/chart-image";
import { notificationImageSecret, type SecretSource } from "@/lib/secrets";

export const NOTIFICATION_IMAGE_PATH = "/api/public/notification-image";
/**
 * How `data` is to be read and drawn. Messages stay in mailboxes for years, so
 * a new version comes in addition to the ones before it.
 */
const VERSION = "1";
/** More than the longest chart needs. */
const MAX_DATA_LENGTH = 2000;

async function signingKey(source: SecretSource): Promise<CryptoKey | null> {
  const secret = await notificationImageSecret(source);
  return secret
    ? crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      )
    : null;
}

const signedText = (data: string) =>
  new TextEncoder().encode(`${VERSION}.${data}`);

/** The address of the picture of a chart; null without a secret to sign it. */
export async function notificationImageUrl(
  source: SecretSource,
  baseUrl: string,
  chart: NotificationChart,
  tone: NotificationTone,
): Promise<string | null> {
  if (!notificationChartOf(chart)) return null;
  const key = await signingKey(source);
  if (!key) return null;
  const data = encodeNotificationChart(notificationChartShape(chart, tone));
  if (data.length > MAX_DATA_LENGTH || !decodeNotificationChart(data))
    return null;
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, signedText(data)),
  );
  const sign = Array.from(signature, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${baseUrl}${NOTIFICATION_IMAGE_PATH}?v=${VERSION}&data=${data}&sign=${sign}`;
}

/** Everything is in the address: nothing is read, and nobody is counted. */
export async function handleNotificationImageRequest(
  request: Request,
  source: SecretSource,
): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const data = searchParams.get("data") ?? "";
  const sign = searchParams.get("sign") ?? "";
  const isReadable =
    searchParams.get("v") === VERSION &&
    data.length > 0 &&
    data.length <= MAX_DATA_LENGTH &&
    /^[0-9a-f]{64}$/.test(sign);
  const key = isReadable ? await signingKey(source) : null;
  const isGenuine =
    key !== null &&
    (await crypto.subtle.verify(
      "HMAC",
      key,
      Uint8Array.from(sign.match(/../g)!, (pair) => parseInt(pair, 16)),
      signedText(data),
    ));
  const shape = isGenuine ? decodeNotificationChart(data) : null;
  if (!shape)
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  return new Response(drawNotificationChart(shape), {
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=31536000, immutable",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "cross-origin",
      "x-content-type-options": "nosniff",
    },
  });
}

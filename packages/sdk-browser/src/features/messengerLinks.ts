/** A WhatsApp or Telegram link is to a person or passes something on. With a
 * recipient it is a contact, even if a text is ready to send. */
export function messenger(
  url: URL,
): [channel: "whatsapp" | "telegram", share: boolean] | undefined {
  const { protocol, hostname, pathname, searchParams } = url;
  if (
    protocol == "whatsapp:" ||
    /^(?:wa\.me|(?:api|web)\.whatsapp\.com)$/.test(hostname)
  )
    return [
      "whatsapp",
      searchParams.has("text") &&
        !searchParams.has("phone") &&
        !/^\/\+?\d/.test(pathname),
    ];
  if (protocol == "tg:" || /^(?:t|telegram)\.me$/.test(hostname))
    return [
      "telegram",
      /^\/share(?:\/|$)/.test(pathname) || /^tg:\/*msg_url/.test(url.href),
    ];
}

// Presentation only: a recognizable icon is never evidence of client identity.
// DCR IDs are opaque, so recognize known callback destinations as well.
const reviewedClientTypes = new Map([
  ["https://chatgpt.com/oauth/client.json", "chatgpt"],
  ["https://chatgpt.com/oauth/codex/client.json", "codex"],
  ["https://claude.ai/oauth/claude-code-client-metadata", "claude-code"],
  ["https://claude.ai/oauth/mcp-oauth-client-metadata", "claude"],
  [
    "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
    "claude",
  ],
]);
const callbackTypes = new Map([
  ["https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt"],
  ["https://claude.ai/api/mcp/auth_callback", "claude"],
]);

export function oauthClientType(id: string, redirect: string, name: string) {
  const reviewed = reviewedClientTypes.get(id);
  if (reviewed) return reviewed;
  const callback = callbackTypes.get(redirect);
  if (callback) return callback;
  // Local CLI clients share loopback redirects. Their self-declared name is
  // only a display hint; do not classify arbitrary remote clients by name.
  try {
    const url = new URL(redirect);
    if (
      url.protocol === "http:" &&
      !url.username &&
      !url.password &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ) {
      switch (name.trim().toLowerCase()) {
        case "codex":
          return "codex";
        case "claude code":
          return "claude-code";
      }
    }
  } catch {
    // Unknown or malformed callback: generic icon.
  }
  return "other";
}

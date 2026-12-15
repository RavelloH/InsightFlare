import { describe, expect, it } from "vitest";

import { oauthClientType } from "./client-presentation";

describe("OAuth client presentation", () => {
  it("recognizes reviewed CIMD clients independently of the callback", () => {
    expect(
      oauthClientType(
        "https://chatgpt.com/oauth/client.json",
        "https://example.test/",
        "Unknown",
      ),
    ).toBe("chatgpt");
    expect(
      oauthClientType(
        "https://chatgpt.com/oauth/codex/client.json",
        "http://localhost/callback",
        "Unknown",
      ),
    ).toBe("codex");
    expect(
      oauthClientType(
        "https://claude.ai/oauth/claude-code-client-metadata",
        "http://localhost/callback",
        "Unknown",
      ),
    ).toBe("claude-code");
    expect(
      oauthClientType(
        "https://claude.ai/oauth/mcp-oauth-client-metadata",
        "https://example.test/",
        "Unknown",
      ),
    ).toBe("claude");
    expect(
      oauthClientType(
        "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
        "https://example.test/",
        "Unknown",
      ),
    ).toBe("claude");
  });
  it("recognizes dynamic clients with known callbacks or local CLI hints", () => {
    expect(
      oauthClientType(
        "opaque",
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "ChatGPT",
      ),
    ).toBe("chatgpt");
    expect(
      oauthClientType(
        "opaque",
        "https://claude.ai/api/mcp/auth_callback",
        "Claude",
      ),
    ).toBe("claude");
    expect(
      oauthClientType("opaque", "http://127.0.0.1:12345/callback", "Codex"),
    ).toBe("codex");
    expect(
      oauthClientType(
        "opaque",
        "http://localhost:4567/callback",
        "Claude Code",
      ),
    ).toBe("claude-code");
  });
  it("does not infer a remote application from an untrusted name or lookalike host", () => {
    for (const redirect of [
      "https://chatgpt.com.evil.test/connector_platform_oauth_redirect",
      "https://chatgpt.com/other",
      "https://evil.test/connector_platform_oauth_redirect",
      "http://localhost.evil.test/callback",
      "invalid",
    ]) {
      expect(oauthClientType("opaque", redirect, "ChatGPT")).toBe("other");
      expect(oauthClientType("opaque", redirect, "Codex")).toBe("other");
    }
  });
});

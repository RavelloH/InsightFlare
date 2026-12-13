// @vitest-environment node
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";

import {
  authenticateDocumentClient,
  ensureDocumentClient,
  verifiedClient,
} from "./cimd";
import { OAuthStore } from "./store";
afterEach(() => vi.unstubAllGlobals());
const id = "https://chatgpt.com/oauth/codex/client.json";
const doc = {
  client_id: id,
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
it("never fetches caller URLs or follows metadata redirects; rejects mismatches, oversized responses and identity drift", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const candidate of [
    "http://localhost/x",
    id + "?x",
    id + "#x",
    "https://127.0.0.1/cb",
    "https://example.org/client.json",
  ])
    expect(await verifiedClient(candidate)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1" },
    }),
  );
  await expect(verifiedClient(id)).rejects.toThrow();
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    redirect: "error",
    credentials: "omit",
  });
  fetcher.mockResolvedValueOnce(
    Response.json({ ...doc, pad: "x".repeat(17000) }),
  );
  await expect(verifiedClient(id)).rejects.toThrow();
  for (const invalid of [
    { client_id: id + "/x" },
    { redirect_uris: ["https://example.org/cb"] },
    { token_endpoint_auth_method: "private_key_jwt" },
  ]) {
    fetcher.mockResolvedValueOnce(Response.json({ ...doc, ...invalid }));
    expect(await verifiedClient(id)).toBeNull();
  }
  fetcher.mockImplementation(() =>
    Response.json(doc, { headers: { "cache-control": "no-store" } }),
  );
  expect(await verifiedClient(id)).toMatchObject({ name: "Codex" });
  expect(await verifiedClient(id)).toMatchObject({ name: "Codex" });
  expect(fetcher).toHaveBeenCalledTimes(7);
});
it("honors a short cache lifetime and pins registration to the instance epoch", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current"}')`,
    );
    const store = new OAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "current",
    );
    const client = "https://claude.ai/oauth/claude-code-client-metadata";
    const fetcher = vi.fn(() =>
      Response.json(
        { ...doc, client_id: client },
        { headers: { "cache-control": "public, max-age=300" } },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT name FROM oauth_clients").get()?.name).toBe(
      "Claude Code",
    );
  } finally {
    db.close();
  }
});
it("validates signed client assertions and atomically rejects replay, missing assertion and wrong audience", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    const store = new OAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
    );
    const chat = "https://chatgpt.com/oauth/client.json",
      jwks = "https://chatgpt.com/oauth/jwks.json",
      issuer = "https://example.org";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: "a",
      alg: "RS256",
      use: "sig",
    };
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url === jwks
          ? { keys: [key] }
          : {
              ...doc,
              client_id: chat,
              redirect_uris: [
                "https://chatgpt.com/connector_platform_oauth_redirect",
              ],
              jwks_uri: jwks,
              token_endpoint_auth_signing_alg: "RS256",
              token_endpoint_auth_method: "private_key_jwt",
            },
      ),
    );
    const verify = (form: URLSearchParams) =>
      authenticateDocumentClient(
        store,
        chat,
        form,
        issuer,
        issuer + "/oauth/token",
      );
    expect(await verify(new URLSearchParams())).toBe(false);
    const enc = (v: object) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    function assertion(aud: string) {
      const body =
        enc({ alg: "RS256", kid: "a" }) +
        "." +
        enc({
          iss: chat,
          sub: chat,
          iat: now,
          exp: now + 120,
          jti: "once",
          aud,
        });
      const jwt =
        body +
        "." +
        sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
      return new URLSearchParams({
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: jwt,
      });
    }
    expect(await verify(assertion(issuer + "/other"))).toBe(false);
    const valid = assertion(issuer);
    expect(await verify(valid)).toBe(true);
    expect(await verify(valid)).toBe(false);
  } finally {
    db.close();
  }
});

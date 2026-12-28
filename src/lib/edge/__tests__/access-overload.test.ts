import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";
import { v1Routes } from "@/lib/hono/routes/v1";
import type { AppEnv } from "@/lib/hono/types";
import { toolPayload } from "@/lib/mcp/__tests__/tool-payload";
import { digest, opaque } from "@/lib/oauth/core";

const origin = "https://instance.example.org";
const scopes = "analytics:read analysis:read";

/** Every statement in the order D1 receives it, including refused ones. */
let sent: string[];
/** D1 refuses the first try of each statement that matches. */
let refuse: (sql: string) => boolean;
let database: DatabaseSync;
let env: Env;
let apiKey: string;

function overloadedDatabase(): D1Database {
  const inner = createSqliteD1Database(database);
  const refused = new Set<string>();
  return {
    prepare(sql: string) {
      const statement = inner.prepare(sql);
      const send = async <T>(run: () => Promise<T>): Promise<T> => {
        sent.push(sql);
        if (refuse(sql) && !refused.has(sql)) {
          refused.add(sql);
          throw new Error(
            "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
          );
        }
        return run();
      };
      const prepared = {
        bind(...values: unknown[]) {
          statement.bind(...values);
          return prepared;
        },
        all: () => send(() => statement.all()),
        first: () => send(() => statement.first()),
        run: () => send(() => statement.run()),
      };
      return prepared as unknown as D1PreparedStatement;
    },
  } as D1Database;
}

const timesSent = (part: string) =>
  sent.filter((sql) => sql.includes(part)).length;

beforeEach(async () => {
  // The shortest wait, because these tests use real time.
  vi.spyOn(Math, "random").mockReturnValue(0);
  sent = [];
  refuse = () => false;
  database = new DatabaseSync(":memory:");
  database.exec(readFileSync("docs/schema.sql", "utf8"));
  database.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO team_members(team_id,user_id,role) VALUES('t','u','owner');
    INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','site.example.org');
  `);
  env = {
    DB: overloadedDatabase(),
    MAIN_SECRET: "access-overload-test-secret",
    INGEST_DO: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 202 }) }),
    },
  } as unknown as Env;
  const key = generateApiKeySecret();
  apiKey = key.apiKey;
  database
    .prepare(
      "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES('k','t','Test',?,?,?)",
    )
    .run(
      key.prefix,
      await hashApiKeySecret(env, key.apiKey),
      JSON.stringify([...scopes.split(" "), "events:write"]),
    );
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
});

async function listFunnels(token: string) {
  const version = "2026-07-28";
  const response = await integrations.request(
    `${origin}/mcp`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "discover",
        "Mcp-Protocol-Version": version,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "discover",
          arguments: {
            type: "resource",
            resourceType: "funnel",
            subject: { type: "site", id: "s" },
          },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
          },
        },
      }),
    },
    env,
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    },
  };
}

describe("access checks while D1 is overloaded", () => {
  it("accepts an API key over MCP and checks the site again", async () => {
    refuse = (sql) => /api_keys|FROM sites/.test(sql);
    const { status, body } = await listFunnels(apiKey);
    expect(status).toBe(200);
    expect(body.result?.isError).not.toBe(true);
    expect(toolPayload(body.result)).toMatchObject({ items: [] });
    expect(timesSent("SELECT id FROM sites")).toBe(2);
    // The refused "last used" time neither fails the call nor is repeated.
    const writes = sent.filter((sql) => /^\s*UPDATE/i.test(sql));
    expect(writes).toHaveLength(1);
    const lookups = sent.filter(
      (sql) => sql.includes("api_keys") && !writes.includes(sql),
    );
    expect(lookups).toHaveLength(2);
    const lastUsed = () =>
      database.prepare("SELECT last_used_at FROM api_keys").get();
    expect(lastUsed()).toEqual({ last_used_at: null });

    refuse = () => false;
    await listFunnels(apiKey);
    expect(lastUsed()).toEqual({ last_used_at: expect.any(Number) });
  });

  it("accepts an OAuth connection over MCP", async () => {
    const token = opaque();
    database
      .prepare("INSERT INTO configs(config_key,value_json) VALUES(?,?)")
      .run(
        "instance",
        JSON.stringify({ publicOrigin: origin, epoch: opaque() }),
      );
    database.exec(`
      INSERT INTO oauth_clients(id,name,redirects,registration,allowed_scope,expires_at)
        VALUES('c','Client','["https://client.example.org/cb"]','manual','${scopes}',unixepoch()+3600);
      INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at)
        VALUES('g','c','u','${origin}/mcp','https://client.example.org/cb','${scopes}','all',unixepoch()+3600);
    `);
    database
      .prepare(
        "INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,expires_at,purge_at) VALUES(?,'g',1,'access',?,unixepoch()+3600,unixepoch()+3600)",
      )
      .run(digest(token), scopes);
    refuse = (sql) => /configs|oauth_|FROM sites/.test(sql);
    const { status, body } = await listFunnels(token);
    expect(status).toBe(200);
    expect(body.result?.isError).not.toBe(true);
    expect(toolPayload(body.result)).toMatchObject({ items: [] });
    expect(timesSent("UPDATE oauth_grants")).toBe(1);
  });

  it("does not repeat what the call itself reads", async () => {
    refuse = (sql) => sql.includes("analysis_definitions");
    const { body } = await listFunnels(apiKey);
    expect(body.result?.isError).toBe(true);
    expect(timesSent("analysis_definitions")).toBe(1);
  });

  it("accepts events and reads the team over the API", async () => {
    refuse = (sql) => /api_keys|FROM "?(?:sites|teams)/.test(sql);
    const app = new Hono<AppEnv>().route("/api/v1", v1Routes);
    const context = {
      waitUntil: (task: Promise<unknown>) => void task.catch(() => undefined),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;
    const send = (path: string, init: RequestInit = {}) =>
      app.request(
        `${origin}/api/v1${path}`,
        {
          ...init,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
        },
        env,
        context,
      );
    const events = await send("/events", {
      method: "POST",
      body: JSON.stringify({ siteId: "s", eventId: "e1", name: "signup" }),
    });
    expect(events.status).toBe(202);
    expect(timesSent("SELECT 1 AS ok FROM sites")).toBe(2);
    expect((await send("/token")).status).toBe(200);
  });
});

// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import type { Env } from "@/lib/edge/types";
import { observabilityMiddleware } from "@/lib/hono/middleware/observability";
import { integrations } from "@/lib/hono/routes/integrations";
import type { AppEnv } from "@/lib/hono/types";
import { digest, opaque } from "@/lib/oauth/core";

const origin = "https://instance.example.org";
const scopes = "analytics:read analysis:read";
const site = { type: "site", id: "s" };

const dashboardConfig = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: { comparison: { mode: "off" } },
  layout: {
    baseColumns: 6,
    items: [{ cardId: "card", size: "fat" }],
    overrides: {},
  },
  cards: [
    {
      id: "card",
      queries: [
        {
          id: "q",
          kind: "fixed",
          source: { type: "site", siteId: "s" },
          context: { filterMode: "inherit", filterDsl: "" },
          definitionId: "traffic.visitors",
          shape: "scalar",
          sourceParams: {},
          semanticParams: {},
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetVersion: 1,
        presetId: "metric",
        bindings: { value: [{ datasetId: "q", fieldId: "value" }] },
      },
    },
  ],
});

let database: DatabaseSync;
let env: Env;
let points: { blobs: string[] }[];

/** The access checks go to the primary database and wait longest, as they do
 * when a replica answers the report. */
function slowAccessDatabase(): D1Database {
  const inner = createSqliteD1Database(database);
  return {
    ...inner,
    prepare(sql: string) {
      const statement = inner.prepare(sql);
      if (/\b(?:visits|dashboards|analysis_definitions)\b/.test(sql))
        return statement;
      const later = async <T>(run: () => Promise<T>) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return run();
      };
      const slow = {
        bind(...values: unknown[]) {
          statement.bind(...values);
          return slow;
        },
        all: () => later(() => statement.all()),
        first: () => later(() => statement.first()),
        run: () => later(() => statement.run()),
      };
      return slow as unknown as D1PreparedStatement;
    },
  } as D1Database;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  points = [];
  database = new DatabaseSync(":memory:");
  database.exec(readFileSync("docs/schema.sql", "utf8"));
  database.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO team_members(team_id,user_id,role) VALUES('t','u','owner');
    INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','site.example.org');
  `);
  env = {
    DB: slowAccessDatabase(),
    MAIN_SECRET: "query-names-test-secret",
    INVOCATION_METRICS: {
      writeDataPoint: (point: { blobs: string[] }) => points.push(point),
    },
  } as unknown as Env;
});

afterEach(() => {
  vi.restoreAllMocks();
  database.close();
});

async function apiKey(): Promise<string> {
  const key = generateApiKeySecret();
  database
    .prepare(
      "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES('k','t','Test',?,?,?)",
    )
    .run(
      key.prefix,
      await hashApiKeySecret(env, key.apiKey),
      JSON.stringify(scopes.split(" ")),
    );
  return key.apiKey;
}

function oauthToken(): string {
  const token = opaque();
  database
    .prepare("INSERT INTO configs(config_key,value_json) VALUES(?,?)")
    .run("instance", JSON.stringify({ publicOrigin: origin, epoch: opaque() }));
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
  return token;
}

/** Calls a tool like a client and returns what the performance page reads. */
async function measure(token: string, name: string, args: object) {
  const version = "2026-07-28";
  const app = new Hono<AppEnv>();
  app.use("*", observabilityMiddleware());
  app.route("/", integrations);
  const waiting: Promise<unknown>[] = [];
  const response = await app.request(
    `${origin}/mcp`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
        "Mcp-Protocol-Version": version,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
          },
        },
      }),
    },
    env,
    {
      waitUntil: (work: Promise<unknown>) => waiting.push(work),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { isError?: boolean } };
  expect(body.result).toBeDefined();
  expect(body.result?.isError).not.toBe(true);
  await Promise.all(waiting);
  expect(points).toHaveLength(1);
  const { blobs } = points.pop()!;
  const details = JSON.parse(blobs[18]!) as {
    queries: { id: string }[];
    coverage: { unknownStatements: number };
  };
  return {
    query: blobs[13],
    names: details.queries.map(({ id }) => id),
    unnamed: details.coverage.unknownStatements,
  };
}

describe("the query that names an MCP call", () => {
  it.each([
    ["an API key", apiKey, "auth.api_keys.lookup_by_prefix"],
    ["an OAuth connection", oauthToken, "oauth.v2.authenticate"],
  ])("is the report, not the checks of %s", async (_, signIn, check) => {
    const token = await signIn();
    const { query, names, unnamed } = await measure(token, "query", {
      type: "traffic",
      view: "pages",
      subject: site,
    });
    expect(query).toBe("analytics.pages");
    expect(names[0]).toBe("analytics.pages");
    expect(names).toEqual(expect.arrayContaining([check, "mcp.sites.first"]));
    expect(unnamed).toBe(0);
  });

  it("is what a call without a report reads", async () => {
    const { query, unnamed } = await measure(oauthToken(), "discover", {
      type: "resource",
      resourceType: "funnel",
      subject: site,
    });
    expect(query).toBe("mcp.analysis_definitions.all");
    expect(unnamed).toBe(0);
  });

  it("is the dashboard, not the check of the sites it reads", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json,config_version,revision) VALUES(?,'u','private','Dashboard',?,2,1)",
      )
      .run(id, JSON.stringify(dashboardConfig));
    const { query, names, unnamed } = await measure(
      oauthToken(),
      "get_resource",
      { type: "dashboard", id, subject: { type: "personal" } },
    );
    expect(query).toBe("dashboards.first");
    expect(names).toContain("dashboards.access.sites");
    expect(unnamed).toBe(0);
  });

  it("is an access check if the call reads nothing else", async () => {
    const { query, unnamed } = await measure(oauthToken(), "get_context", {});
    expect(query).toMatch(/^(?:oauth\.v2|system\.configs)\./);
    expect(unnamed).toBe(0);
  });
});

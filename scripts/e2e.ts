#!/usr/bin/env tsx

import { Buffer } from "node:buffer";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { createScriptLogger } from "./shared/logger";
import { ROOT_DIR } from "./shared/paths";

const rlog = createScriptLogger({ logFile: "e2e.log" });
const MIGRATION_PROGRESS_MAX = 85;
const TRACKER_BUILD_PROGRESS = 90;
const PREPARATION_PROGRESS_MAX = 100;
const E2E_INITIAL_NOW_MS = Date.UTC(2026, 6, 13, 12);

interface Options {
  debug: boolean;
  headed: boolean;
  production: boolean;
  keep: boolean;
  /** Docker image to run the application in, instead of Cloudflare's runtime. */
  selfHosted: string | undefined;
  serve: boolean;
  ui: boolean;
  updateSnapshots: boolean;
  workers: number | undefined;
  grep: string | undefined;
}

interface Environment {
  adminPassword: string;
  archiveBucketName: string;
  baseURL: string;
  configPath: string;
  controlToken: string;
  directory: string;
  id: string;
  mainSecret: string;
  mockControlToken: string;
  nowMs: number;
  persistencePath: string;
  port: number;
  testSitePort: number;
  testSiteURL: string;
}

interface StartedProcess {
  child: ChildProcess;
  exited: Promise<void>;
  name: string;
}

interface StartedTestSite {
  mailbox: MockEmail[];
  server: Server;
  url: string;
}

interface MockEmail {
  authorization: string;
  body: Record<string, unknown>;
  id: string;
}

type ResendMockMode =
  "bad_request" | "rate_limited" | "server_error" | "success";

const E2E_GITHUB_RELEASES = [
  {
    author: { login: "insightflare-e2e" },
    body: "E2E mock release notes",
    created_at: "2026-07-13T12:00:00.000Z",
    draft: false,
    html_url: "https://example.test/releases/v0.5.0",
    id: 1,
    name: "InsightFlare E2E release",
    prerelease: false,
    published_at: "2026-07-13T12:00:00.000Z",
    tag_name: "v0.5.0",
    target_commitish: "e2e-release",
    updated_at: "2026-07-13T12:00:00.000Z",
  },
];
const E2E_RELEASE_INDEX = E2E_GITHUB_RELEASES.map((release) => ({
  tagName: release.tag_name,
  name: release.name,
  htmlUrl: release.html_url,
  changelogPath: `changelog/${release.tag_name}.md`,
  publishedAt: release.published_at,
  createdAt: release.created_at,
  updatedAt: release.updated_at,
  targetCommitish: release.target_commitish,
  authorLogin: release.author.login,
  draft: release.draft,
  prerelease: release.prerelease,
}));
const E2E_RELEASE_NOTES = "E2E mock release notes";

function optionValue(argv: string[], name: string): string | undefined {
  const flag = `--${name}`;
  const index = argv.indexOf(flag);
  if (index >= 0) return argv[index + 1];
  return argv
    .find((value) => value.startsWith(`${flag}=`))
    ?.slice(flag.length + 1);
}

function parseWorkers(argv: string[]): number | undefined {
  const value = optionValue(argv, "workers");
  if (value === undefined) return undefined;
  const workers = Number(value);
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("--workers must be a positive integer.");
  }
  if (workers !== 1) {
    throw new Error(
      "E2E scenarios share one linear stateful environment; --workers must be 1.",
    );
  }
  return workers;
}

function parseOptions(argv: string[]): Options {
  return {
    debug: argv.includes("--debug"),
    headed: argv.includes("--headed"),
    production: argv.includes("--production"),
    keep: argv.includes("--keep"),
    selfHosted: optionValue(argv, "self-hosted"),
    serve: argv.includes("--serve"),
    ui: argv.includes("--ui"),
    updateSnapshots: argv.includes("--update-snapshots"),
    workers: parseWorkers(argv),
    grep: optionValue(argv, "grep"),
  };
}

function runId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
}

function tomlString(value: string): string {
  return JSON.stringify(value.replace(/\\/g, "/"));
}

function workerName(id: string): string {
  return `insightflare-e2e-${id.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
}

function generatedWranglerConfig(input: {
  adminPassword: string;
  archiveBucketName: string;
  controlToken: string;
  id: string;
  mainSecret: string;
  nowMs: number;
  resendApiUrl: string;
  testSiteURL: string;
}): string {
  const root = (relativePath: string) =>
    tomlString(path.join(ROOT_DIR, relativePath));
  const name = workerName(input.id);

  return `name = ${tomlString(name)}
main = ${root("src/server.ts")}
compatibility_date = "2026-03-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]

[assets]
directory = ${root("public")}
binding = "ASSETS"

[vars]
DEMO_MODE = "0"
DISABLE_CRON_TASKS = "1"
INSIGHTFLARE_E2E = "1"
INSIGHTFLARE_NOTIFICATION_CHANNELS = "1"
INSIGHTFLARE_E2E_CONTROL_TOKEN = ${tomlString(input.controlToken)}
INSIGHTFLARE_E2E_NOW = ${tomlString(String(input.nowMs))}
INSIGHTFLARE_E2E_TEST_SITE_URL = ${tomlString(input.testSiteURL)}
INSIGHTFLARE_E2E_CLOUDFLARE_API_URL = ${tomlString(`${input.resendApiUrl.replace("/resend/emails", "/cloudflare/client/v4/accounts")}`)}
INSIGHTFLARE_E2E_RESEND_API_URL = ${tomlString(input.resendApiUrl)}
INSIGHTFLARE_E2E_TURNSTILE_SITEVERIFY_URL = ${tomlString(`${input.resendApiUrl.replace("/resend/emails", "/turnstile/siteverify")}`)}
MAIN_SECRET = ${tomlString(input.mainSecret)}
BOOTSTRAP_ADMIN_PASSWORD = ${tomlString(input.adminPassword)}
SESSION_WINDOW_MINUTES = "30"
SCRIPT_CACHE_TTL_SECONDS = "600"
[[durable_objects.bindings]]
name = "INGEST_DO"
class_name = "IngestDurableObject"

[[durable_objects.bindings]]
name = "TASK_RUNNER_DO"
class_name = "TaskRunner"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["IngestDurableObject", "TaskRunner"]

[[d1_databases]]
binding = "DB"
database_name = ${tomlString(name)}
database_id = ${tomlString(name)}
migrations_dir = ${root("migrations")}

[[kv_namespaces]]
binding = "SITE_SETTINGS_KV"
id = ${tomlString(name)}

[[r2_buckets]]
binding = "ARCHIVE_BUCKET"
bucket_name = ${tomlString(input.archiveBucketName)}

[[analytics_engine_datasets]]
binding = "REQUEST_ANALYTICS"
dataset = "insightflare_e2e_request_events"

[[analytics_engine_datasets]]
binding = "TRAFFIC_ANALYTICS"
dataset = "insightflare_e2e_traffic_events"

[[analytics_engine_datasets]]
binding = "EVENT_ANALYTICS"
dataset = "insightflare_e2e_event_facts"
`;
}

async function findOpenPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => resolve());
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (!address || typeof address === "string") {
    throw new Error("Unable to allocate an E2E port.");
  }
  return address.port;
}

async function writeRunManifest(
  environment: Environment,
  options: Options,
): Promise<void> {
  await fs.writeFile(
    path.join(environment.directory, "manifest", "run.json"),
    `${JSON.stringify(
      {
        baseURL: environment.baseURL,
        createdAt: new Date().toISOString(),
        clock: {
          initialNow: new Date(environment.nowMs).toISOString(),
          nowMs: environment.nowMs,
          sessionWindowMinutes: 30,
          timeZone: "Asia/Shanghai",
        },
        debug: options.debug,
        headed: options.headed,
        production: options.production,
        selfHosted: options.selfHosted ?? null,
        keep: options.keep,
        phase: 3,
        port: environment.port,
        runId: environment.id,
        testSiteURL: environment.testSiteURL,
        ui: options.ui,
        workers: options.workers ?? 1,
      },
      null,
      2,
    )}\n`,
  );
}

async function createEnvironment(options: Options): Promise<Environment> {
  const id = runId();
  const directory = path.resolve(".tmp", "e2e", id);
  const configDirectory = path.join(directory, "config");
  const persistencePath = path.join(directory, "state");
  await Promise.all([
    fs.mkdir(path.join(directory, "artifacts"), { recursive: true }),
    fs.mkdir(configDirectory, { recursive: true }),
    fs.mkdir(path.join(directory, "logs"), { recursive: true }),
    fs.mkdir(path.join(directory, "manifest"), { recursive: true }),
    fs.mkdir(persistencePath, { recursive: true }),
  ]);

  const environment: Environment = {
    adminPassword: `e2e-${Buffer.from(randomBytes(24)).toString("hex")}`,
    archiveBucketName: `${workerName(id)}-archive`,
    baseURL: "",
    configPath: path.join(configDirectory, "wrangler.e2e.toml"),
    controlToken: Buffer.from(randomBytes(32)).toString("hex"),
    directory,
    id,
    mainSecret: Buffer.from(randomBytes(32)).toString("hex"),
    mockControlToken: Buffer.from(randomBytes(32)).toString("hex"),
    nowMs: E2E_INITIAL_NOW_MS,
    persistencePath,
    port: await findOpenPort(),
    testSitePort: await findOpenPort(),
    testSiteURL: "",
  };
  environment.baseURL = `http://127.0.0.1:${environment.port}`;
  environment.testSiteURL = `http://127.0.0.1:${environment.testSitePort}`;

  await fs.writeFile(
    environment.configPath,
    generatedWranglerConfig({
      adminPassword: environment.adminPassword,
      archiveBucketName: environment.archiveBucketName,
      controlToken: environment.controlToken,
      id: environment.id,
      mainSecret: environment.mainSecret,
      nowMs: environment.nowMs,
      resendApiUrl: `${environment.testSiteURL}/resend/emails`,
      testSiteURL: environment.testSiteURL,
    }),
  );
  await writeRunManifest(environment, options);
  return environment;
}

function testSiteHtml(workerURL: string, requestURL: URL): string {
  const siteId = requestURL.searchParams.get("siteId") || "";
  const scriptURL = `${workerURL}/script.js?siteId=${encodeURIComponent(siteId)}`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>InsightFlare E2E Test Site</title>
<script defer src="${scriptURL}"></script></head>
<body><main><h1>E2E Test Site</h1><a id="product-link" href="/product?siteId=${encodeURIComponent(siteId)}">Product</a>
<button id="signup" data-insightflare-event="signup_clicked" data-insightflare-event-plan="pro">Sign up</button>
<button id="spa-route">SPA checkout</button></main>
<script>document.getElementById('spa-route').addEventListener('click',()=>history.pushState({},'', '/spa/checkout?siteId=${encodeURIComponent(siteId)}&utm_source=e2e'));</script>
</body></html>`;
}

function json(response: ServerResponse, body: unknown) {
  response.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(`${JSON.stringify(body)}\n`);
}

function releaseJson(response: ServerResponse, body: unknown) {
  response.writeHead(200, {
    "access-control-allow-origin": "*",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(`${JSON.stringify(body)}\n`);
}

function jsonEachRow(rows: Record<string, unknown>[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function mockAnalyticsTimestamp(sql: string): number {
  const match = sql.match(/timestamp\s*<=\s*toDateTime\((\d+)\)/);
  const toSeconds = Number(match?.[1]);
  return (
    (Number.isFinite(toSeconds) ? toSeconds : Date.now() / 1000) * 1000 - 60_000
  );
}

function mockAnalyticsRows(sql: string): Record<string, unknown>[] {
  const timestampMs = mockAnalyticsTimestamp(sql);
  const timestamp = new Date(timestampMs).toISOString();
  const normalDetail = /e2e-normal-trace/i.test(sql);
  const dispositionFilters = [
    ...sql.matchAll(/intDiv\(double19,\s*128\)\s*%\s*2\s*(=|!=)\s*0/gi),
  ];
  const finalDispositionFilter =
    dispositionFilters[dispositionFilters.length - 1]?.[1];
  const source =
    normalDetail || finalDispositionFilter === "=" ? "included" : "blocked";
  const sourceCounts =
    source === "blocked"
      ? {
          total: 2,
          normalRequests: 0,
          suspectedBotRequests: 0,
          botRequests: 2,
          customBlockedRequests: 0,
          includedRequests: 0,
          blockedRequests: 2,
          pageviews: 0,
          customEvents: 0,
          affectedSites: 1,
          uniqueAsns: 1,
          uniqueCountries: 1,
        }
      : {
          total: 3,
          normalRequests: 3,
          suspectedBotRequests: 0,
          botRequests: 0,
          customBlockedRequests: 0,
          includedRequests: 3,
          blockedRequests: 0,
          pageviews: 2,
          customEvents: 1,
          affectedSites: 1,
          uniqueAsns: 1,
          uniqueCountries: 1,
        };
  if (sql.includes("AS timestampMs")) {
    return [
      {
        avgLatencyMs: source === "included" ? 42 : undefined,
        blockedCount: sourceCounts.blockedRequests,
        botCount: sourceCounts.botRequests,
        count: sourceCounts.total,
        customBlockedCount: sourceCounts.customBlockedRequests,
        customEvents: sourceCounts.customEvents,
        includedCount: sourceCounts.includedRequests,
        maxSampleInterval: source === "blocked" ? 2 : 3,
        normalCount: sourceCounts.normalRequests,
        p50LatencyMs: source === "included" ? 40 : undefined,
        p75LatencyMs: source === "included" ? 45 : undefined,
        p95LatencyMs: source === "included" ? 50 : undefined,
        p99LatencyMs: source === "included" ? 50 : undefined,
        pageviewCount: sourceCounts.pageviews,
        suspectedBotCount: sourceCounts.suspectedBotRequests,
        timestampMs,
        totalCount: sourceCounts.total,
        weightedRequestCount: sourceCounts.total,
      },
    ];
  }
  if (sql.includes("AS pointCount")) {
    return [
      {
        country: "CN",
        latitude: source === "included" ? 31.23 : 39.9,
        longitude: source === "included" ? 121.47 : 116.4,
        maxSampleInterval: source === "blocked" ? 2 : 3,
        pointCount: sourceCounts.total,
      },
    ];
  }
  if (sql.includes("blob3 AS reasons") && !sql.includes("blob1 AS kind")) {
    return [
      {
        maxSampleInterval: 2,
        reasons: "e2e_mock",
        weight: 2,
      },
    ];
  }
  if (sql.includes("double4 AS asn") && !sql.includes("blob1 AS kind")) {
    return [
      {
        asn: "64512",
        asOrganization: "E2E Bot Network",
        count: 2,
        botCount: 2,
        maxSampleInterval: 2,
      },
    ];
  }
  if (sql.includes("sum(_sample_interval) AS total")) {
    return [
      {
        ...sourceCounts,
        ...(source === "included"
          ? {
              latencySampleWeight: 3,
              latencyWeightedSumMs: 126,
              p50LatencyMs: 40,
              p75LatencyMs: 45,
              p95LatencyMs: 50,
              p99LatencyMs: 50,
            }
          : {}),
        maxSampleInterval: source === "blocked" ? 2 : 3,
      },
    ];
  }
  if (sql.includes("count() AS total")) {
    return [
      { ...sourceCounts, maxSampleInterval: source === "blocked" ? 2 : 3 },
    ];
  }
  if (sql.includes(" AS label")) {
    const label = sql.includes("blob2 AS label")
      ? source === "blocked"
        ? "bot"
        : "normal"
      : source === "blocked"
        ? "E2E Bot Network"
        : "E2E Normal Network";
    return [
      {
        botCount: sourceCounts.botRequests,
        count: sourceCounts.total,
        label,
        maxSampleInterval: source === "blocked" ? 2 : 3,
      },
    ];
  }
  if (sql.includes("blob2 AS category")) {
    const isBlockedEvent = source === "blocked";
    return [
      {
        asn: isBlockedEvent ? 64512 : 64513,
        asOrganization: isBlockedEvent
          ? "E2E Bot Network"
          : "E2E Normal Network",
        botScore: isBlockedEvent ? 5 : undefined,
        category: isBlockedEvent ? "bot" : "normal",
        disposition: isBlockedEvent ? "blocked" : "included",
        city: isBlockedEvent ? "Beijing" : "Shanghai",
        continent: "AS",
        country: "CN",
        edgeLatencyMs: isBlockedEvent ? undefined : 42,
        eventAt: timestampMs,
        hostname: "app.example.test",
        ip: isBlockedEvent ? "198.51.100.8" : "",
        kind: isBlockedEvent ? "bot" : "pageview",
        latitude: isBlockedEvent ? 39.9 : 31.23,
        longitude: isBlockedEvent ? 116.4 : 121.47,
        origin: "https://app.example.test",
        pathname: isBlockedEvent ? "/crawl" : "/home",
        rayId: isBlockedEvent ? "e2e-bot-ray" : "e2e-normal-ray",
        reasons: isBlockedEvent ? "e2e_mock" : "",
        receivedAt: timestampMs,
        region: isBlockedEvent ? "Beijing" : "Shanghai",
        requestMethod: "GET",
        sampleWeight: isBlockedEvent ? 2 : 3,
        schemaVersion: 2,
        siteId: "",
        timestamp,
        traceId: isBlockedEvent ? "e2e-bot-trace" : "e2e-normal-trace",
        userAgent: isBlockedEvent ? "E2E Bot" : "Mozilla/5.0 E2E",
        userAgentLength: isBlockedEvent ? 7 : 14,
        flags: isBlockedEvent ? 140 : 14,
      },
    ];
  }
  if (sql.includes("blob6 AS origin")) {
    return [
      {
        asn: 64513,
        asOrganization: "E2E Normal Network",
        category: "normal",
        city: "Shanghai",
        continent: "AS",
        disposition: "included",
        country: "CN",
        edgeLatencyMs: 42,
        eventAt: timestampMs,
        hostname: "app.example.test",
        kind: "pageview",
        latitude: 31.23,
        longitude: 121.47,
        origin: "https://app.example.test",
        pathname: "/home",
        rayId: "e2e-normal-ray",
        reasons: "",
        receivedAt: timestampMs,
        region: "Shanghai",
        requestMethod: "GET",
        siteId: "",
        timestamp,
        traceId: "e2e-normal-trace",
        userAgentLength: 12,
      },
    ];
  }
  return [];
}

async function requestText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function requestBody(request: IncomingMessage) {
  try {
    const body = JSON.parse(await requestText(request)) as unknown;
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function startTestSite(
  workerURL: string,
  port: number,
  controlToken: string,
): Promise<StartedTestSite> {
  const mailbox: MockEmail[] = [];
  let resendMode: ResendMockMode = "success";
  const server = createServer((request, response) => {
    void (async () => {
      const requestURL = new URL(request.url || "/", "http://127.0.0.1");
      if (
        request.method === "POST" &&
        requestURL.pathname === "/resend/emails"
      ) {
        if (resendMode !== "success") {
          const status =
            resendMode === "bad_request"
              ? 400
              : resendMode === "rate_limited"
                ? 429
                : 500;
          response.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
          });
          response.end(
            `${JSON.stringify({
              message: `E2E forced Resend ${resendMode}`,
            })}\n`,
          );
          return;
        }
        const id = `e2e-email-${mailbox.length + 1}`;
        mailbox.push({
          authorization: String(request.headers.authorization || ""),
          body: await requestBody(request),
          id,
        });
        json(response, { id });
        return;
      }
      if (
        request.method === "POST" &&
        requestURL.pathname === "/__e2e__/resend/mode"
      ) {
        if (request.headers["x-insightflare-e2e-token"] !== controlToken) {
          response.writeHead(403, {
            "content-type": "application/json; charset=utf-8",
          });
          response.end(`${JSON.stringify({ error: "Forbidden" })}\n`);
          return;
        }
        const body = await requestBody(request);
        const mode = String(body.mode || "");
        if (
          mode !== "success" &&
          mode !== "bad_request" &&
          mode !== "rate_limited" &&
          mode !== "server_error"
        ) {
          response.writeHead(400, {
            "content-type": "application/json; charset=utf-8",
          });
          response.end(`${JSON.stringify({ error: "Invalid Resend mode" })}\n`);
          return;
        }
        resendMode = mode;
        json(response, { mode: resendMode });
        return;
      }
      if (
        request.method === "POST" &&
        requestURL.pathname === "/turnstile/siteverify"
      ) {
        const body = new URLSearchParams(await requestText(request));
        json(
          response,
          body.get("secret") === "e2e-turnstile-secret" &&
            body.get("response") === "e2e-turnstile-pass"
            ? { hostname: "127.0.0.1", success: true }
            : { "error-codes": ["invalid-input-response"], success: false },
        );
        return;
      }
      if (
        request.method === "POST" &&
        /^\/cloudflare\/client\/v4\/accounts\/[^/]+\/analytics_engine\/sql$/.test(
          requestURL.pathname,
        )
      ) {
        if (request.headers.authorization !== "Bearer e2e-cloudflare-token") {
          response.writeHead(403, {
            "content-type": "application/json; charset=utf-8",
          });
          response.end(
            `${JSON.stringify({
              errors: [
                { code: 1001, message: "E2E Cloudflare token rejected" },
              ],
            })}\n`,
          );
          return;
        }
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
        });
        response.end(
          jsonEachRow(mockAnalyticsRows(await requestText(request))),
        );
        return;
      }
      if (
        request.method === "GET" &&
        requestURL.pathname === "/github/repos/RavelloH/InsightFlare/releases"
      ) {
        releaseJson(response, E2E_GITHUB_RELEASES);
        return;
      }
      if (
        request.method === "GET" &&
        requestURL.pathname === "/github/.github/releases/version.json"
      ) {
        releaseJson(response, E2E_RELEASE_INDEX);
        return;
      }
      if (
        request.method === "GET" &&
        /^\/github\/(?:\.github\/releases\/i18n\/[^/]+|changelog)\/v0\.5\.0\.md$/.test(
          requestURL.pathname,
        )
      ) {
        response.writeHead(200, {
          "access-control-allow-origin": "*",
          "content-type": "text/plain; charset=utf-8",
        });
        response.end(`${E2E_RELEASE_NOTES}\n`);
        return;
      }
      if (
        request.method === "GET" &&
        requestURL.pathname === "/__e2e__/mailbox"
      ) {
        if (request.headers["x-insightflare-e2e-token"] !== controlToken) {
          response.writeHead(403, {
            "content-type": "application/json; charset=utf-8",
          });
          response.end(`${JSON.stringify({ error: "Forbidden" })}\n`);
          return;
        }
        json(response, { messages: mailbox });
        return;
      }
      // The loopback fixture can return a genuine document 404 without
      // Playwright interception, which can omit Navigation Timing metadata.
      const status =
        requestURL.searchParams.get("__e2e_document_status") === "404"
          ? 404
          : 200;
      response.writeHead(status, {
        "cache-control": "no-store",
        "content-type": "text/html; charset=utf-8",
      });
      response.end(testSiteHtml(workerURL, requestURL));
    })().catch((error: unknown) => {
      rlog.file.error(
        `E2E test site failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!response.headersSent) {
        response.writeHead(500, {
          "content-type": "text/plain; charset=utf-8",
        });
      }
      response.end("E2E test site error");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Unable to start E2E test site.");
  return { mailbox, server, url: `http://127.0.0.1:${address.port}` };
}

async function stopTestSite(testSite: StartedTestSite | null): Promise<void> {
  if (!testSite) return;
  testSite.server.closeAllConnections();
  await new Promise<void>((resolve) => testSite.server.close(() => resolve()));
}

function childExitError(
  name: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): Error {
  const reason = signal
    ? `received ${signal}`
    : `exited with code ${code ?? 1}`;
  return new Error(`${name} ${reason}.`);
}

function interruptionError(signal: NodeJS.Signals): Error {
  return new Error(`E2E interrupted by ${signal}.`);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error("E2E was interrupted.");
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise<void>((resolve) => child.once("close", () => resolve())),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
  if (child.exitCode !== null) return;

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn(
        "taskkill",
        ["/pid", String(child.pid), "/t", "/f"],
        {
          stdio: "ignore",
        },
      );
      killer.once("close", () => resolve());
      killer.once("error", () => resolve());
    });
    return;
  }
  child.kill("SIGKILL");
}

async function migrationFileCount(): Promise<number> {
  const entries = await fs.readdir(path.join(ROOT_DIR, "migrations"), {
    withFileTypes: true,
  });
  const count = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith(".sql"),
  ).length;
  if (count === 0) throw new Error("No D1 migration files were found.");
  return count;
}

function createMigrationProgress(totalMigrations: number): {
  complete: () => boolean;
  update: (chunk: Buffer) => void;
} {
  const completedMigrations = new Set<string>();
  let output = "";
  let progress = 0;

  const update = (chunk: Buffer) => {
    output += chunk.toString();
    for (const match of output.matchAll(/│\s*([^│\r\n]+?\.sql)\s*│\s*✅/g)) {
      completedMigrations.add(match[1].trim());
    }

    const nextProgress = Math.floor(
      (completedMigrations.size / totalMigrations) * MIGRATION_PROGRESS_MAX,
    );
    if (nextProgress > progress) {
      progress = nextProgress;
      rlog.progress(progress, PREPARATION_PROGRESS_MAX);
    }
  };

  return {
    complete: () => progress >= MIGRATION_PROGRESS_MAX,
    update,
  };
}

async function runCommand(input: {
  args: string[];
  env?: NodeJS.ProcessEnv;
  logPath: string;
  name: string;
  onOutput?: (chunk: Buffer) => void;
  showOutput?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  throwIfAborted(input.signal);
  const log = await fs.open(input.logPath, "w");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, input.args, {
        cwd: ROOT_DIR,
        env: input.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const abort = () => {
        void terminateChild(child);
      };
      if (input.signal?.aborted) abort();
      else input.signal?.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (input.showOutput) process.stdout.write(chunk);
        rlog.file.info(chunk.toString());
        input.onOutput?.(chunk);
        void log.write(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (input.showOutput) process.stderr.write(chunk);
        rlog.file.info(chunk.toString());
        input.onOutput?.(chunk);
        void log.write(chunk);
      });
      child.once("error", reject);
      child.once("close", (code, signal) => {
        input.signal?.removeEventListener("abort", abort);
        if (code === 0) resolve();
        else reject(childExitError(input.name, code, signal));
      });
    });
  } finally {
    await log.close();
  }
}

async function runPreparationStep<T>(
  name: string,
  task: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  rlog.file.info(`[Preparation] ${name}`);

  try {
    const result = await task();
    rlog.file.info(
      `${name} completed in ${((Date.now() - startedAt) / 1000).toFixed(2)}s.`,
    );
    return result;
  } catch (error) {
    rlog.error(
      `${name} failed after ${((Date.now() - startedAt) / 1000).toFixed(2)}s.`,
    );
    throw error;
  }
}

async function startProcess(input: {
  args: string[];
  command?: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  name: string;
}): Promise<StartedProcess> {
  const log = await fs.open(input.logPath, "w");
  const child = spawn(input.command ?? process.execPath, input.args, {
    cwd: ROOT_DIR,
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(childExitError(input.name, code, signal));
    });
  });
  void exited.catch(() => undefined);

  const write = (chunk: Buffer) => {
    rlog.file.info(chunk.toString());
    void log.write(chunk);
  };
  child.stdout?.on("data", write);
  child.stderr?.on("data", write);
  child.once("close", () => {
    void log.close();
  });

  return { child, exited, name: input.name };
}

async function waitForReady(
  baseURL: string,
  worker: StartedProcess,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + 120_000;
  let lastError = "";
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const exited = await Promise.race([
      worker.exited.then(
        () => "stopped",
        (error: unknown) => error,
      ),
      new Promise<"running">((resolve) =>
        setTimeout(() => resolve("running"), 0),
      ),
    ]);
    if (exited !== "running") {
      throw exited instanceof Error
        ? exited
        : new Error("E2E worker stopped before becoming ready.");
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      let response: Response;
      try {
        response = await fetch(`${baseURL}/healthz`, {
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      }
      if (response.ok) return;
      lastError = `health check returned ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`E2E worker did not become ready: ${lastError}`);
}

async function initializeE2eClock(environment: Environment): Promise<void> {
  const response = await fetch(`${environment.baseURL}/__e2e__/clock/set`, {
    body: JSON.stringify({ nowMs: environment.nowMs }),
    headers: {
      "content-type": "application/json",
      "x-insightflare-e2e-token": environment.controlToken,
    },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Unable to initialize E2E clock: ${response.status}.`);
  }
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 5_000,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function verifyTestServices(environment: Environment): Promise<void> {
  const [page, mailbox, releases] = await Promise.all([
    fetchWithTimeout(environment.testSiteURL),
    fetchWithTimeout(`${environment.testSiteURL}/__e2e__/mailbox`, {
      headers: { "x-insightflare-e2e-token": environment.mockControlToken },
    }),
    fetchWithTimeout(
      `${environment.testSiteURL}/github/repos/RavelloH/InsightFlare/releases`,
    ),
  ]);

  if (!page.ok) {
    throw new Error(`E2E test site returned ${page.status}.`);
  }
  if (!mailbox.ok) {
    throw new Error(`E2E mailbox mock returned ${mailbox.status}.`);
  }
  if (!releases.ok) {
    throw new Error(`E2E GitHub mock returned ${releases.status}.`);
  }

  const messages = (await mailbox.json()) as { messages?: unknown[] };
  if (!Array.isArray(messages.messages)) {
    throw new Error("E2E mailbox mock returned an invalid payload.");
  }
  const mockReleases = (await releases.json()) as unknown;
  if (!Array.isArray(mockReleases) || mockReleases.length === 0) {
    throw new Error("E2E GitHub mock returned an invalid payload.");
  }
}

async function writeFailureSummary(
  environment: Environment,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await fs.writeFile(
    path.join(environment.directory, "manifest", "failure.json"),
    `${JSON.stringify(
      {
        artifacts: "artifacts/playwright",
        error: message,
        logs: [
          "logs/migrations.log",
          "logs/tracker-build.log",
          "logs/worker.log",
          "logs/playwright.log",
        ],
        retainedAt: new Date().toISOString(),
        runId: environment.id,
        seedManifest: "manifest/seed.json",
      },
      null,
      2,
    )}\n`,
  );
}

async function stopProcess(
  processToStop: StartedProcess | null,
): Promise<void> {
  if (!processToStop) return;
  await terminateChild(processToStop.child);
}

function workerEnvironment(environment: Environment): NodeJS.ProcessEnv {
  return {
    ...process.env,
    BOOTSTRAP_ADMIN_PASSWORD: environment.adminPassword,
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: environment.configPath,
    INSIGHTFLARE_LOCAL_PERSISTENCE_PATH: environment.persistencePath,
    INSIGHTFLARE_E2E: "1",
    INSIGHTFLARE_E2E_GITHUB_API_BASE: `${environment.testSiteURL}/github`,
    INSIGHTFLARE_PORT: String(environment.port),
    MAIN_SECRET: environment.mainSecret,
  };
}

/**
 * Runs the build in the container, with the same settings as the local Worker.
 * The image brings the runtime; the application is mounted because a test
 * build contains the address of this run's GitHub mock.
 */
function selfHostedArgs(environment: Environment, image: string): string[] {
  const service = environment.testSiteURL;
  const settings = {
    BOOTSTRAP_ADMIN_PASSWORD: environment.adminPassword,
    DISABLE_CRON_TASKS: "1",
    // The mocks run on this machine.
    INSIGHTFLARE_ALLOW_PRIVATE_NETWORK: "1",
    INSIGHTFLARE_E2E: "1",
    INSIGHTFLARE_E2E_CLOUDFLARE_API_URL: `${service}/cloudflare/client/v4/accounts`,
    INSIGHTFLARE_E2E_CONTROL_TOKEN: environment.controlToken,
    INSIGHTFLARE_E2E_EXTENSION: "/e2e/extension.mjs",
    INSIGHTFLARE_E2E_NOW: String(environment.nowMs),
    INSIGHTFLARE_E2E_RESEND_API_URL: `${service}/resend/emails`,
    INSIGHTFLARE_E2E_TEST_SITE_URL: service,
    INSIGHTFLARE_E2E_TURNSTILE_SITEVERIFY_URL: `${service}/turnstile/siteverify`,
    INSIGHTFLARE_TRUST_PROXY: "1",
    MAIN_SECRET: environment.mainSecret,
    PORT: String(environment.port),
  };
  return [
    "run",
    "--rm",
    `--name=${workerName(environment.id)}`,
    "--network=host",
    "--read-only",
    "--tmpfs=/tmp",
    // The tests read the database file, so it belongs to the same user.
    `--user=${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    `--volume=${environment.persistencePath}:/data`,
    `--volume=${path.join(ROOT_DIR, "dist")}:/app/dist:ro`,
    `--volume=${path.join(ROOT_DIR, "e2e", "self-hosted")}:/e2e:ro`,
    ...Object.entries(settings).map(
      ([name, value]) => `--env=${name}=${value}`,
    ),
    image,
  ];
}

function localBin(packageName: string, relativePath: string): string {
  return path.join(ROOT_DIR, "node_modules", packageName, relativePath);
}

async function runPlaywright(
  environment: Environment,
  options: Options,
  signal?: AbortSignal,
): Promise<void> {
  const args = [
    localBin("@playwright/test", "cli.js"),
    "test",
    "e2e/e2e.spec.ts",
    "--config",
    "playwright.config.ts",
  ];
  if (options.debug) args.push("--debug");
  if (options.headed) args.push("--headed");
  if (options.ui) args.push("--ui");
  if (options.updateSnapshots) args.push("--update-snapshots=all");
  if (options.workers) args.push("--workers=" + options.workers);
  if (options.grep) args.push("--grep=" + options.grep);

  await runCommand({
    args,
    env: {
      ...process.env,
      INSIGHTFLARE_E2E_PRODUCTION: options.production ? "1" : "0",
      INSIGHTFLARE_E2E_ADMIN_PASSWORD: environment.adminPassword,
      INSIGHTFLARE_E2E_ARCHIVE_BUCKET: environment.archiveBucketName,
      INSIGHTFLARE_E2E_ARTIFACTS: path.join(
        environment.directory,
        "artifacts",
        "playwright",
      ),
      INSIGHTFLARE_E2E_REPORTS: path.join(
        environment.directory,
        "artifacts",
        "reports",
      ),
      INSIGHTFLARE_E2E_CONTROL_TOKEN: environment.controlToken,
      INSIGHTFLARE_E2E_BASE_URL: environment.baseURL,
      INSIGHTFLARE_E2E_CONFIG_PATH: environment.configPath,
      INSIGHTFLARE_E2E_D1_NAME: workerName(environment.id),
      INSIGHTFLARE_E2E_MANIFEST: path.join(
        environment.directory,
        "manifest",
        "seed.json",
      ),
      INSIGHTFLARE_E2E_PERSISTENCE_PATH: environment.persistencePath,
      INSIGHTFLARE_E2E_SELF_HOSTED: options.selfHosted ? "1" : "0",
      INSIGHTFLARE_E2E_NOW_MS: String(environment.nowMs),
      INSIGHTFLARE_E2E_MOCK_CONTROL_TOKEN: environment.mockControlToken,
      INSIGHTFLARE_E2E_RUN_ID: environment.id,
      INSIGHTFLARE_E2E_TEST_SITE_URL: environment.testSiteURL,
    },
    logPath: path.join(environment.directory, "logs", "playwright.log"),
    name: "Playwright",
    showOutput: true,
    signal,
  });
}

function waitForShutdown(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (options.production && !options.grep && !options.serve)
    throw new Error(
      "--production requires --grep or --serve; the complete development E2E graph contains development-only fixtures.",
    );
  let worker: StartedProcess | null = null;
  let testSite: StartedTestSite | null = null;
  let environment: Environment | null = null;
  let failure: unknown = null;
  let succeeded = false;
  const startedAt = Date.now();
  const shutdown = new AbortController();
  const requestShutdown = (signal: NodeJS.Signals) => {
    if (shutdown.signal.aborted) return;
    rlog.warn(`Received ${signal}; stopping E2E services...`);
    shutdown.abort(interruptionError(signal));
    void stopTestSite(testSite);
    void stopProcess(worker);
  };
  process.once("SIGINT", requestShutdown);
  process.once("SIGTERM", requestShutdown);

  try {
    rlog.info("InsightFlare E2E");
    const activeEnvironment = await createEnvironment(options);
    environment = activeEnvironment;
    throwIfAborted(shutdown.signal);
    rlog.info("Preparing isolated E2E environment...");
    rlog.progress(0, PREPARATION_PROGRESS_MAX);
    rlog.file.info(`E2E run: ${activeEnvironment.id}`);
    rlog.file.info(`E2E state: ${activeEnvironment.persistencePath}`);

    const env = workerEnvironment(activeEnvironment);
    // Vite derives import.meta.env.DEV/PROD from NODE_ENV, not only --mode.
    // Do not inherit a developer's production setting in a dev-fixture run.
    const viteEnv = {
      ...env,
      NODE_ENV: options.production ? "production" : "development",
    };
    // The container applies the migrations itself when it starts.
    if (!options.selfHosted) {
      const updateMigrationProgress = createMigrationProgress(
        await migrationFileCount(),
      );
      await runPreparationStep("Applying D1 migrations", () =>
        runCommand({
          args: [
            localBin("wrangler", "bin/wrangler.js"),
            "d1",
            "migrations",
            "apply",
            workerName(activeEnvironment.id),
            "--config",
            activeEnvironment.configPath,
            "--local",
            "--persist-to",
            activeEnvironment.persistencePath,
          ],
          env,
          logPath: path.join(
            activeEnvironment.directory,
            "logs",
            "migrations.log",
          ),
          name: "D1 migrations",
          onOutput: updateMigrationProgress.update,
          signal: shutdown.signal,
        }),
      );
      if (!updateMigrationProgress.complete()) {
        rlog.progress(MIGRATION_PROGRESS_MAX, PREPARATION_PROGRESS_MAX);
      }
    }
    await runPreparationStep("Building tracker SDK", () =>
      runCommand({
        args: [
          localBin("tsx", "dist/cli.mjs"),
          path.join(ROOT_DIR, "packages", "sdk-browser", "build.ts"),
        ],
        env,
        logPath: path.join(
          activeEnvironment.directory,
          "logs",
          "tracker-build.log",
        ),
        name: "tracker build",
        signal: shutdown.signal,
      }),
    );
    rlog.progress(TRACKER_BUILD_PROGRESS, PREPARATION_PROGRESS_MAX);
    if (options.production || options.selfHosted) {
      rlog.info("Building isolated Worker artifacts...");
      await runPreparationStep("Building production Worker", () =>
        runCommand({
          args: [
            localBin("vite", "bin/vite.js"),
            "build",
            "--mode",
            options.production ? "production" : "development",
          ],
          env: viteEnv,
          logPath: path.join(
            activeEnvironment.directory,
            "logs",
            "production-build.log",
          ),
          name: "production build",
          signal: shutdown.signal,
        }),
      );
    }
    await runPreparationStep("Starting local Worker", async () => {
      const startedWorker = await startProcess({
        command: options.selfHosted ? "docker" : undefined,
        args: options.selfHosted
          ? selfHostedArgs(activeEnvironment, options.selfHosted)
          : options.production
            ? [
                localBin("vite", "bin/vite.js"),
                "preview",
                "--mode",
                "production",
                "--host",
                "127.0.0.1",
                "--port",
                String(activeEnvironment.port),
                "--strictPort",
              ]
            : [localBin("vite", "bin/vite.js"), "dev", "--mode", "development"],
        env: viteEnv,
        logPath: path.join(activeEnvironment.directory, "logs", "worker.log"),
        name: "E2E worker",
      });
      worker = startedWorker;
      await waitForReady(
        activeEnvironment.baseURL,
        startedWorker,
        shutdown.signal,
      );
      await initializeE2eClock(activeEnvironment);
    });
    throwIfAborted(shutdown.signal);
    testSite = await runPreparationStep("Starting E2E test site", () =>
      startTestSite(
        activeEnvironment.baseURL,
        activeEnvironment.testSitePort,
        activeEnvironment.mockControlToken,
      ),
    );
    if (testSite.url !== activeEnvironment.testSiteURL) {
      throw new Error("E2E test site started on an unexpected port.");
    }
    await runPreparationStep("Verifying E2E test services", () =>
      verifyTestServices(activeEnvironment),
    );
    throwIfAborted(shutdown.signal);
    await writeRunManifest(activeEnvironment, options);
    rlog.progress(PREPARATION_PROGRESS_MAX, PREPARATION_PROGRESS_MAX);
    rlog.success("Test environment is ready.");
    if (options.serve) {
      rlog.info(
        "Seeding the serving environment through the linear E2E flow...",
      );
      await runPlaywright(activeEnvironment, options, shutdown.signal);
      throwIfAborted(shutdown.signal);
      rlog.success("Serving environment has been seeded.");
      const serveDetails = [
        `Base URL: ${activeEnvironment.baseURL}`,
        `Test site URL: ${activeEnvironment.testSiteURL}`,
        "Admin username: admin",
        `Admin password: ${activeEnvironment.adminPassword}`,
        `Run directory: ${activeEnvironment.directory}`,
      ].join("\n");
      rlog.info(serveDetails);
      console.log(serveDetails);
      console.log("E2E environment is serving. Press Ctrl+C to stop.");
      await waitForShutdown(shutdown.signal);
      succeeded = true;
      return;
    }
    rlog.info("Running Playwright E2E...");
    await runPlaywright(activeEnvironment, options, shutdown.signal);
    throwIfAborted(shutdown.signal);
    succeeded = true;
    rlog.success(
      `E2E passed in ${((Date.now() - startedAt) / 1000).toFixed(2)}s.`,
    );
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    process.removeListener("SIGINT", requestShutdown);
    process.removeListener("SIGTERM", requestShutdown);
    await stopTestSite(testSite);
    await stopProcess(worker);
    if (environment) {
      if (succeeded && !options.keep && !options.serve) {
        await fs.rm(environment.directory, { force: true, recursive: true });
      } else if (failure) {
        await writeFailureSummary(environment, failure);
        rlog.info(`E2E run directory retained: ${environment.directory}`);
      } else {
        rlog.info(`E2E run directory retained: ${environment.directory}`);
      }
    }
  }
}

main().catch((error: unknown) => {
  rlog.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

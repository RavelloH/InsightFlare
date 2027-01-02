// Writes the workerd configuration for a built application (dist/).
//
// The native format is needed because a wrangler.json cannot point the D1
// binding at another service. Everything but the database uses what workerd
// brings: Durable Objects, KV, cron triggers, static assets and the Cache API.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WORKERD_CONFIG } from "./volume.mjs";

/** What a binding of Analytics Engine writes here: see observability.mjs. */
const OBSERVED = {
  REQUEST_ANALYTICS: "requests",
  INVOCATION_METRICS: "invocations",
};

// Settings of the application that an operator may set. Values stay in the
// environment: the configuration only names them.
const PASSED_ON = [
  "MAIN_SECRET",
  "DAILY_SALT_SECRET",
  "BOOTSTRAP_ADMIN_PASSWORD",
  "DISABLE_CRON_TASKS",
  "DISABLE_AUTOMATIC_ISSUE_FEEDBACK",
  "DISABLE_PERFORMANCE_REPORTING",
  "INSIGHTFLARE_AE_ACCOUNT_ID",
  "INSIGHTFLARE_AE_API_TOKEN",
  "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED",
  "INSIGHTFLARE_LOGIN_TURNSTILE_DISABLED",
  "INSIGHTFLARE_NOTIFICATION_CHANNELS",
  "CANIUSE_API_BASE_URL",
  "EXCHANGE_RATE_API_BASE_URL",
  "GEO_LOCALE_API_BASE_URL",
  "MAP_RELAY_BASE_URL",
  "PARQUET_WASM_URL",
  "SCRIPT_CACHE_TTL_SECONDS",
  "SESSION_WINDOW_MINUTES",
  "SITE_META_API_BASE_URL",
];

const q = JSON.stringify;
const list = (items) => `[${items.join(",\n    ")}]`;

function files(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name)),
    );
}

// A host without IPv6 cannot open the socket that serves both versions.
export const everyAddress = () =>
  existsSync("/proc/net/if_inet6") ? "*" : "0.0.0.0";

/**
 * @param {{
 *   application: string, data: string, run: string, port: number,
 *   env: NodeJS.ProcessEnv, observabilitySocket?: string, extend?: (context: object) => {
 *     place?: object, names?: string[], services?: string[],
 *     bindings?: string[], workers?: string,
 *   },
 * }} options `extend` adds what the E2E tests need and the image does not have;
 *   the image holds no such module. `observabilitySocket` is where the data
 *   points go; without it there are no bindings for them.
 * @returns {string} the path of the configuration
 */
export function writeConfig(options) {
  const { application, data, run, port, env } = options;
  const server = path.join(application, "server");
  const client = path.join(application, "client");
  const wrangler = JSON.parse(
    readFileSync(path.join(server, "wrangler.json"), "utf8"),
  );
  for (const name of ["objects", "kv", "cache"])
    mkdirSync(path.join(data, name), { recursive: true });

  const main = path.normalize(wrangler.main);
  const modules = files(server)
    .filter((name) => /\.(?:js|mjs|wasm)$/.test(name))
    // The first module is the entry point.
    .sort((a, b) => Number(b === main) - Number(a === main))
    .map(
      (name) =>
        `(name=${q(name)},${name.endsWith(".wasm") ? "wasm" : "esModule"}=embed ${q(path.join(server, name))})`,
    );
  const extra = options.extend?.({ data, env, wrangler }) ?? {};
  const names = [...PASSED_ON, ...(extra.names ?? [])].filter(
    (name) => env[name] !== undefined,
  );
  const variables = [
    ...Object.entries(wrangler.vars ?? {})
      .filter(([name]) => !names.includes(name))
      .map(([name, value]) => `(name=${q(name)},text=${q(String(value))})`),
    ...names.map((name) => `(name=${q(name)},fromEnvironment=${q(name)})`),
  ];
  const objects = wrangler.durable_objects.bindings;
  const kv = wrangler.kv_namespaces.map(({ binding }) => binding);
  const headersFile = path.join(client, "_headers");
  const assets = {
    ...(existsSync(headersFile)
      ? { headers: readFileSync(headersFile, "utf8") }
      : {}),
  };
  const compatibility = `compatibilityDate=${q(wrangler.compatibility_date)}`;
  // For workerd's own modules, which ask for RPC.
  const builtIn = `compatibilityDate="2026-03-01"`;
  const front = fileURLToPath(new URL("front.mjs", import.meta.url));
  const observed = options.observabilitySocket
    ? (wrangler.analytics_engine_datasets ?? []).filter(
        ({ binding }) => OBSERVED[binding],
      )
    : [];
  const metrics = fileURLToPath(
    new URL("observability-binding.mjs", import.meta.url),
  );

  const text = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services=${list([
    `(name="front",worker = .front)`,
    `(name="assets",assets=(path=${q(client)},config=${q(JSON.stringify(assets))},userWorker="app"))`,
    `(name="app",worker = .app)`,
    `(name="kv",worker = .kv)`,
    `(name="cron",worker = .cron)`,
    `(name="cache",cache=(path=${q(path.join(data, "cache"))}))`,
    `(name="objects",disk=(path=${q(path.join(data, "objects"))},writable=true))`,
    `(name="kv-data",disk=(path=${q(path.join(data, "kv"))},writable=true))`,
    `(name="database",external=(address=${q(`unix:${path.join(run, "sqlite.sock")}`)},http=()))`,
    `(name="internet",network=(allow=${env.INSIGHTFLARE_ALLOW_PRIVATE_NETWORK === "1" ? `["public","private"]` : `["public"]`},tlsOptions=(trustBrowserCas=true)))`,
    ...(observed.length > 0
      ? [
          `(name="observability",external=(address=${q(`unix:${options.observabilitySocket}`)},http=()))`,
        ]
      : []),
    ...(extra.services ?? []),
  ])},
  sockets=[(name="http",address=${q(`${everyAddress()}:${port}`)},http=(),service="front")],
  logging=(structuredLogging=true)${
    observed.length > 0
      ? `,
  extensions=[(modules=[(name="insightflare:metrics",internal=true,esModule=embed ${q(metrics)})])]`
      : ""
  }
);

const front :Workerd.Worker = (
  ${builtIn},
  modules=[(name="front.mjs",esModule=embed ${q(front)})],
  bindings=[
    (name="APP",service="assets"),
    (name="PLACE",json=${q(q(extra.place ?? {}))}),
    (name="TRUST_PROXY",text=${q(env.INSIGHTFLARE_TRUST_PROXY ?? "0")}),
    (name="CLIENT_IP_HEADER",text=${q(env.INSIGHTFLARE_CLIENT_IP_HEADER || "x-forwarded-for")})
  ]
);

const app :Workerd.Worker = (
  ${compatibility},
  compatibilityFlags=${q(wrangler.compatibility_flags)},
  modules=${list(modules)},
  durableObjectNamespaces=${list(
    objects.map(
      ({ class_name: name }) =>
        `(className=${q(name)},uniqueKey=${q(`insightflare-${name}`)},enableSql=true)`,
    ),
  )},
  durableObjectStorage=(localDisk="objects"),
  cacheApiOutbound="cache",
  bindings=${list([
    ...objects.map(
      ({ name, class_name: className }) =>
        `(name=${q(name)},durableObjectNamespace=${q(className)})`,
    ),
    ...kv.map(
      (name) =>
        `(name=${q(name)},kvNamespace=(name="kv",props=(json=${q(q({ namespace: name }))})))`,
    ),
    `(name="DB",wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="database")]))`,
    ...observed.map(
      ({ binding }) =>
        `(name=${q(binding)},wrapped=(moduleName="insightflare:metrics",innerBindings=[(name="dataset",text=${q(OBSERVED[binding])}),(name="service",service="observability")]))`,
    ),
    ...(extra.bindings ?? []),
    ...variables,
  ])}
);

const kv :Workerd.Worker = (
  ${builtIn},
  modules=[(name="kv.js",bundled="/workerd/kv.js")],
  durableObjectNamespaces=[(className="KVNamespace",uniqueKey="insightflare-kv",enableSql=true)],
  durableObjectStorage=(localDisk="kv-data"),
  bindings=[(name="SHARD",durableObjectNamespace="KVNamespace"),(name="BLOBS",service="kv-data")]
);

const cron :Workerd.Worker = (
  ${builtIn},
  compatibilityFlags=["service_binding_extra_handlers"],
  modules=[(name="cron.js",bundled="/workerd/cron.js")],
  durableObjectNamespaces=[(className="Schedule",uniqueKey="insightflare-cron",enableSql=true)],
  durableObjectStorage=(localDisk="objects"),
  bindings=[
    (name="SCHEDULE",durableObjectNamespace="Schedule"),
    (name="CRONS",json=${q(q({ app: wrangler.triggers?.crons ?? [] }))}),
    (name="app",service="app")
  ]
);
${extra.workers ?? ""}`;
  const file = path.join(run, WORKERD_CONFIG);
  writeFileSync(file, text);
  return file;
}
